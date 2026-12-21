import { consent } from "../../../../lib/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(req: Request): Promise<Response> {
  return consent(req);
}
