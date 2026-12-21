export function publicOrigin(req?: Request): string {
  const configured = process.env.APP_ORIGIN?.trim().replace(/\/$/, "") ?? "";
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") return "https://nexusbrain.apps.grok.bot";
  if (req) return new URL(req.url).origin;
  return "http://127.0.0.1:3000";
}
