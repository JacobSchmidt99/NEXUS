import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setTimeout as wait } from "node:timers/promises";

export function review(prompt, env = process.env, spawn = spawnSync) {
  if (env.OPENAI_API_KEY || env.CODEX_API_KEY || !env.REVIEW_DIR)
    throw Error("Check authentication and review directory");
  const safe = Object.fromEntries(
    Object.entries(env).filter(([k]) =>
      /^(HOME|USERPROFILE|PATH|APPDATA|LOCALAPPDATA|SYSTEMROOT|TMP|TEMP|TMPDIR|CODEX_HOME|PATHEXT)$/i.test(
        k,
      ),
    ),
  );
  const cli = (args, input) =>
    spawn(env.CODEX_BIN || "codex", args, {
      cwd: env.REVIEW_DIR,
      env: safe,
      encoding: "utf8",
      timeout: 900000,
      input,
      maxBuffer: 4000000,
    });
  const login = cli(["login", "status"]);
  if (
    login.status !== 0 ||
    !/logged in (using|with) chatgpt/i.test(login.stdout + " " + login.stderr)
  )
    throw Error("ChatGPT login required");
  const r = cli(
    [
      "exec",
      "--ignore-user-config",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "-c",
      'model_provider="openai"',
      "-",
    ],
    "Review only. Do not deploy or dispatch.\n" + prompt,
  );
  if (r.status !== 0 || !r.stdout.trim()) throw Error("Review failed");
  const text = r.stdout.replaceAll("\u0000","").trim();
  if (!text) throw Error("Empty result");
  if (text.length > 18000) return text.slice(0,17900).replace(/[\uD800-\uDBFF]$/, "") + "\n[Runner output shortened at 18,000 units. Request a focused follow-up.]";
  return text;
}
export function decodeReply(body, name) {
  if (body.error) {
    if (
      name === "submit_result" &&
      ["Run closed", "Invalid run", "Unknown task"].includes(body.error.message)
    ) {
      console.error("Result rejected for closed or stale run");
      return null;
    }
    throw Error("Dispatcher rejected request");
  }
  return JSON.parse(body.result.content[0].text);
}
export const endpoint = "https://nexusbrain.apps.grok.bot/api/dispatch/mcp";
export async function worker(env, beforeReview = () => {}) {
  const url = new URL(env.DISPATCH_URL);
  if (
    !env.DISPATCH_CODEX ||
    env.RUN_CODEX !== "yes" ||
    (url.href !== endpoint && url.href !== "http://127.0.0.1:4782/mcp")
  )
    throw Error("Check runner configuration");
  async function rpc(name, args = {}) {
    const r = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        authorization: "Bearer " + env.DISPATCH_CODEX,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    if (r.status === 413 && name === "submit_result") {
      console.error(
        "Result exceeds server limit. Check the run before retrying.",
      );
      return null;
    }
    const body = await r.json();
    return decodeReply(body, name);
  }
  let pending;
  for (;;) {
    try {
      if (!pending) {
        const job = await rpc("claim_task");
        if (job) {
          pending = {
            id: job.id,
            run: job.run,
            status: "failed",
            result: "Review failed. Check login, quota and CLI.",
          };
          try {
            beforeReview();
            pending.result = review(job.prompt, env);
            pending.status = "completed";
          } catch {}
        }
      }
      if (pending) {
        await rpc("submit_result", pending);
        pending = null;
      }
    } catch {
      console.error(
        "Dispatcher unavailable or job closed. Check service and job status.",
      );
    }
    await wait(60_000);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await worker(process.env);
