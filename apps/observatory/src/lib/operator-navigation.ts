/** Treat the redirect target as an untrusted, local-only navigation value. */
export function safeOperatorNext(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(raw) || raw.startsWith("//")) return "/";
  const origin = "https://observatory.invalid";
  try {
    const url = new URL(raw, origin);
    if (url.origin !== origin || url.pathname === "/login" || url.pathname.startsWith("/api/")) return "/";
    return url.pathname + url.search + url.hash;
  } catch { return "/"; }
}
