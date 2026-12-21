export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(): Response {
  return Response.json({ error: "This endpoint is no longer available." }, { status: 410 });
}
