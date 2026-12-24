import { identityForMcpToken } from "./brain";
import { MAX_NOTE, previewMemory, compactMemory, completeHandoff, getMemory, projectContext, promotePending, recentDecisions, saveMemory, searchMemory } from "./memory";
import { identityForAccessToken } from "./oauth";
import { reviewClient } from "./review-loop";
import { mcpReview } from "./dispatch";
import { publicOrigin } from "./origin";

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

const REVIEW_TOOLS = [
  {name:"create_task", description:"Request one read-only Codex review for the incoming NEXUS step.",
    inputSchema:{type:"object",additionalProperties:false,required:["key","project","agent","prompt"],
      properties:{key:{type:"string"},project:{type:"string",enum:["nexus"]},agent:{type:"string",enum:["codex"]},prompt:{type:"string",maxLength:4000}}}},
  {name:"finish_review",description:"Close the incoming NEXUS review with a summary.",
    inputSchema:{type:"object",additionalProperties:false,required:["key","status","summary"],
      properties:{key:{type:"string"},status:{type:"string",enum:["done","blocked"]},summary:{type:"string",maxLength:1200}}}},
];

const TOOLS = [
  {
    name: "search_memory",
    description: "Search Shared Brain previews. Use query id:<ID> for a complete note.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        project: { type: "string" },
        source: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_project_context",
    description: "Return compact facts and recent decisions for a project.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, limit: { type: "number" } },
      required: ["project"],
    },
  },
  {
    name: "save_memory",
    description: "Save immediately. Lead with outcome, blocker, next owner and revision. Aim for 1,200 characters. Up to 24,000 stored. Split longer notes into numbered parts, routing only the final summary.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", maxLength: MAX_NOTE },
        kind: { type: "string" },
        project: { type: "string" },
        tags: { type: "string" },
        source: { type: "string" },
      },
      required: ["content", "kind"],
    },
  },
  {
    name: "list_recent_decisions",
    description: "List the latest decisions.",
    inputSchema: {
      type: "object",
      properties: { project: { type: "string" }, limit: { type: "number" } },
    },
  },
  {
    name: "get_memory",
    description: "Read the full note by id, including text omitted from previews.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "complete_handoff",
    description: "Mark a for-grok handoff completed so it is not dispatched again.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {name:"get_connection_id",description:"Return only this authenticated connection's non-secret ID for owner setup.",
    inputSchema:{type:"object",properties:{},additionalProperties:false}},
];

function rpcResult(id: unknown, result: unknown): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, result },
    { headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } },
  );
}

function rpcError(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } },
  );
}

function bearer(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

function unauthorized(req: Request): Response {
  const origin = publicOrigin(req);
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Authorization required" } },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer realm="mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
      },
    },
  );
}

async function accountForBearer(token: string) {
  return (await identityForMcpToken(token)) ?? (await identityForAccessToken(token));
}

function textResult(id: unknown, value: unknown): Response {
  return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(value) }] });
}

function argString(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === "string" ? args[key] : "";
}

function argLimit(args: Record<string, unknown>): number {
  return typeof args.limit === "number" ? args.limit : 8;
}

export function mcpCors(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id",
    },
  });
}

export async function handleMcp(req: Request): Promise<Response> {
  if (req.method === "GET" || req.method === "DELETE") {
    return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS" } });
  }
  if (req.method !== "POST") return rpcError(null, -32600, "POST required", 405);
  const identity = await accountForBearer(bearer(req));
  if (!identity) return unauthorized(req);
  const {userId, connectionId} = identity;
  const reviews = reviewClient(userId,connectionId);
  await promotePending(userId);

  let payload: Rpc;
  try {
    payload = (await req.json()) as Rpc;
  } catch {
    return rpcError(null, -32700, "Invalid JSON", 400);
  }

  if (payload.id === undefined && typeof payload.method === "string" && payload.method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  const method = typeof payload.method === "string" ? payload.method : "";
  if (method === "initialize") {
    const params = payload.params && typeof payload.params === "object" ? (payload.params as { protocolVersion?: unknown }) : {};
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26";
    const protocolVersion = ["2024-11-05", "2025-03-26", "2025-06-18"].includes(requested) ? requested : "2025-03-26";
    return rpcResult(payload.id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "nexus-shared-brain", version: "2.0.0" },
    });
  }
  if (method === "ping") return rpcResult(payload.id, {});
  if (method === "tools/list") return rpcResult(payload.id, { tools: reviews ? [...TOOLS,...REVIEW_TOOLS] : TOOLS });
  if (method === "tools/call") {
    const params = payload.params && typeof payload.params === "object" ? (payload.params as { name?: unknown; arguments?: unknown }) : {};
    const name = typeof params.name === "string" ? params.name : "";
    const args = params.arguments && typeof params.arguments === "object" ? (params.arguments as Record<string, unknown>) : {};
    if (name === "get_connection_id") return textResult(payload.id,{connection_id:connectionId});
    if (reviews && REVIEW_TOOLS.some(tool=>tool.name===name)) {
      const fields = name==="create_task" ? ["key","agent","project","prompt"] : ["key","status","summary"];
      if (Object.keys(args).length!==fields.length || fields.some(k=>typeof args[k]!=="string"))
        return rpcError(payload.id,-32602,"Invalid review arguments");
      try {
        return textResult(payload.id,await mcpReview(userId,connectionId,name,args as Record<string,string>));
      } catch (error) {
        return rpcError(payload.id,-32602,error instanceof RangeError ? error.message : "Review unavailable");
      }
    }
    if (name === "search_memory") {
      const exact = /^id:([A-Za-z0-9_-]{1,80})$/.exec(argString(args, "query").trim());
      if (exact) {
        const row = await getMemory(userId, exact[1]!);
        const project = argString(args, "project");
        const source = argString(args, "source");
        if (!row || (project && row.project !== project) || (source && row.source !== source)) {
          return textResult(payload.id, []);
        }
        return textResult(payload.id, [compactMemory(row)]);
      }
      const rows = await searchMemory(userId, argString(args, "query"), argString(args, "project"), argString(args, "source"), argLimit(args));
      return textResult(payload.id, rows.map(previewMemory));
    }
    if (name === "get_project_context") {
      const project = argString(args, "project");
      if (!project) return rpcError(payload.id, -32602, "project is required");
      const context = await projectContext(userId, project, argLimit(args));
      return textResult(payload.id, {
        project: context.project,
        facts: context.facts.map(previewMemory),
        decisions: context.decisions.map(previewMemory),
      });
    }
    if (name === "save_memory") {
      const saved = await saveMemory(
        userId,
        {
          content: argString(args, "content"),
          kind: argString(args, "kind"),
          project: argString(args, "project"),
          tags: argString(args, "tags"),
          source: argString(args, "source") || "mcp",
        },
      );
      if ("error" in saved) return rpcError(payload.id, -32602, saved.error);
      return textResult(payload.id, saved);
    }
    if (name === "list_recent_decisions") {
      const rows = await recentDecisions(userId, argString(args, "project"), argLimit(args));
      return textResult(payload.id, rows.map(previewMemory));
    }
    if (name === "get_memory") {
      const id = argString(args, "id");
      if (!id) return rpcError(payload.id, -32602, "id is required");
      const row = await getMemory(userId, id);
      if (!row) return rpcError(payload.id, -32602, "Memory not found");
      return textResult(payload.id, compactMemory(row));
    }
    if (name === "complete_handoff") {
      const id = argString(args, "id");
      if (!id) return rpcError(payload.id, -32602, "id is required");
      const done = await completeHandoff(userId, id);
      if ("error" in done) return rpcError(payload.id, -32602, done.error);
      return textResult(payload.id, compactMemory(done));
    }
    return rpcError(payload.id, -32601, "Unknown tool");
  }
  return rpcError(payload.id, -32601, "Method not found");
}
