// Explicit hosted opt-in. Keep this credential out of provider environments.
const [name = "get_agent_status", json = "{}"] = process.argv.slice(2);
if (!process.env.DISPATCH_OWNER) throw Error("Set DISPATCH_OWNER");
const r = await fetch(
  process.env.NEXUS_HOSTED === "yes"
    ? "https://nexusbrain.apps.grok.bot/api/dispatch/mcp"
    : "http://127.0.0.1:" + (Number(process.env.PORT) || 4782) + "/mcp",
  {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: "Bearer " + process.env.DISPATCH_OWNER,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: JSON.parse(json) },
    }),
  },
);
if (!r.ok) throw Error("HTTP " + r.status);
const body = await r.json();
if (body.error) throw Error(body.error.message);
console.log(JSON.stringify(JSON.parse(body.result.content[0].text), null, 2));
