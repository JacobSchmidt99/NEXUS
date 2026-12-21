import { corsPreflight, registerClient } from "../../lib/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function OPTIONS(): Response {
  return corsPreflight();
}

export function POST(req: Request): Promise<Response> {
  return registerClient(req);
}
