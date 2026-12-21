import { handleAuth } from "../../../../lib/cloud-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, context: { params: Promise<{ action: string }> }): Promise<Response> {
  const { action } = await context.params;
  return handleAuth(req, action);
}

export async function POST(req: Request, context: { params: Promise<{ action: string }> }): Promise<Response> {
  const { action } = await context.params;
  return handleAuth(req, action);
}
