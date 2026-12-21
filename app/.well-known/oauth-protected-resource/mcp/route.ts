import { corsPreflight, protectedResourceMetadata } from "../../../../lib/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function OPTIONS(): Response {
  return corsPreflight();
}

export function GET(req: Request): Response {
  return protectedResourceMetadata(req);
}
