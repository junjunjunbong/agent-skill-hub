/**
 * Minimal cookie handling for the one session cookie this server sets. A
 * hand-rolled parser keeps the dependency surface small for the Phase 6
 * supply-chain audit; the session id needs no signing because it is itself a
 * 256-bit random secret.
 */

/** Parses a Cookie request header into name → value (first wins). */
export function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === undefined) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (name !== "" && !cookies.has(name)) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

/**
 * Serializes the session cookie (Phase 6 §3.1): HttpOnly so page scripts
 * can never read it, SameSite=Strict so other sites never send it, Path=/
 * for the whole local app. No Secure attribute: the app is plain-HTTP
 * localhost, and the value dies with the server process anyway.
 */
export function serializeSessionCookie(name: string, value: string): string {
  return `${name}=${value}; HttpOnly; SameSite=Strict; Path=/`;
}
