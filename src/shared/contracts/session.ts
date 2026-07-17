/** Body of POST /api/v1/session/exchange (Phase 6 §3.1). */
export interface SessionExchangeRequest {
  token: string;
}

/**
 * Returned by a successful exchange and by GET /api/v1/session. The CSRF
 * token is scoped to the session cookie set alongside it; the session id
 * itself never appears in a response body.
 */
export interface SessionStatusResponse {
  authenticated: true;
  csrfToken: string;
}
