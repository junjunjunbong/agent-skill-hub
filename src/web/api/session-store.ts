/**
 * In-memory session state shared between the fetch layer and the session
 * gate. The CSRF token lives only in this module (and React state derived
 * from it) — never in localStorage, sessionStorage, or the URL, so closing
 * the tab forgets it and a fresh GET /api/v1/session recovers it.
 */

let csrfToken: string | null = null;
let onUnauthorized: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

/** The session gate registers a callback to flip the UI into its
 * "session expired" state whenever any API call answers 401. */
export function setOnUnauthorized(callback: (() => void) | null): void {
  onUnauthorized = callback;
}

export function notifyUnauthorized(): void {
  onUnauthorized?.();
}
