import { handleBrain } from "../../../lib/cloud-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(req: Request): Promise<Response> {
  return handleBrain(req);
}

export function POST(req: Request): Promise<Response> {
  return handleBrain(req);
}
