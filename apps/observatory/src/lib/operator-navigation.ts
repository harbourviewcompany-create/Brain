/** Treat the redirect target as an untrusted, local-only navigation value. */
export function safeOperatorNext(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || /[\\\u0000-\u001f\u007f]/.test(raw) || raw.startsWith("//")) return "/";
  const origin = "https://observatory.invalid";
  try {
    const url = new URL(raw, origin);
    // URL normalization can turn an initially single-slash path into a
    // scheme-relative target. Revalidate the returned value.
    const target = url.pathname + url.search + url.hash;
    if (url.origin !== origin || target.startsWith("//") ||
        url.pathname === "/login" || url.pathname.startsWith("/login/") ||
        url.pathname === "/api" || url.pathname.startsWith("/api/")) return "/";
    if (new URL(target, origin).origin !== origin) return "/";
    return target;
  } catch { return "/"; }
}
