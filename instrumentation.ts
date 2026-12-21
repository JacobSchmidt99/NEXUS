export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { requireSessionSecret } = await import("./lib/session");
  requireSessionSecret();
}
