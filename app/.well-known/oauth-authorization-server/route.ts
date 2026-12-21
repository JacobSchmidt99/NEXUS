import { authorizationServerMetadata, corsPreflight } from "../../../lib/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function OPTIONS(): Response {
  return corsPreflight();
}

export function GET(req: Request): Response {
  return authorizationServerMetadata(req);
}
