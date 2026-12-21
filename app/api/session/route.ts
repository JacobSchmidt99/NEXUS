export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function gone(): Response {
  return Response.json({ error: "This endpoint is no longer available." }, { status: 410 });
}

export function GET(): Response {
  return gone();
}

export function POST(): Response {
  return gone();
}

export function DELETE(): Response {
  return gone();
}
