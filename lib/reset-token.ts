export function resetTokenFromLocation(href: string): string | null {
  const url = new URL(href);
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  return hash.get("reset_token");
}
