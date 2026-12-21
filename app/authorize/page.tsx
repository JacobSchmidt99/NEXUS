import { Suspense } from "react";
import { Authorize } from "../../components/Authorize";
import { previewClient } from "../../lib/oauth";

export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<{ client_id?: string; redirect_uri?: string }>;
}) {
  const params = await searchParams;
  const preview = await previewClient(params.client_id ?? "", params.redirect_uri ?? "");
  return (
    <Suspense fallback={<main className="auth-gate"><p className="status">Loading…</p></main>}>
      <Authorize clientName={preview?.name ?? ""} redirectUri={preview?.redirectUri ?? ""} />
    </Suspense>
  );
}
