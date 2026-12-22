import { beginLimit, readLimitedText } from "../../lib/limit";
import { handleMcp, mcpCors } from "../../lib/mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function OPTIONS(): Response {
  return mcpCors();
}

export function GET(req: Request): Promise<Response> {
  return handleMcp(req);
}

export function DELETE(req: Request): Promise<Response> {
  return handleMcp(req);
}

export async function POST(req: Request): Promise<Response> {
  const slot = await beginLimit(req, "mcp");
  if (!slot.ok) {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Too many requests" } }, { status: 429 });
  }
  try {
    const text = await readLimitedText(req, 196_608);
    if (text === null) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request is too large" } }, { status: 413 });
    }
    return await handleMcp(
      new Request(req.url, {
        method: "POST",
        headers: req.headers,
        body: text,
      }),
    );
  } finally {
    slot.done();
  }
}
