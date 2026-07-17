import { randomBytes, timingSafeEqual } from "node:crypto";

/** Cookie carrying the in-memory session id (HttpOnly; SameSite=Strict). */
export const SESSION_COOKIE_NAME = "agent_skill_hub_session";
/** Header every non-GET API request must carry (plan §14.1, Phase 6 §3.2). */
export const CSRF_HEADER_NAME = "x-agent-skill-hub-csrf";
/**
 * URL-fragment parameter the CLI uses to hand the bootstrap token to the UI.
 * Fragments never reach HTTP requests or server logs (Phase 6 §3.1).
 */
export const BOOTSTRAP_FRAGMENT_PARAM = "bootstrap";

/** A bootstrap token is only good for the first minutes after startup. */
const DEFAULT_BOOTSTRAP_TTL_MS = 15 * 60_000;
/** Sessions idle longer than this must re-bootstrap (sliding expiry). */
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60_000;

export interface SessionManagerOptions {
  bootstrapTtlMs?: number;
  sessionTtlMs?: number;
  /** Injectable clock so expiry paths are testable without real waits. */
  now?: () => number;
}

interface SessionRecord {
  csrfToken: string;
  expiresAt: number;
}

function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time string comparison; length is checked first (Phase 6 §3.2). */
export function secretsEqual(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * In-memory localhost session state (Phase 6 §3.1). One single-use bootstrap
 * token exists per server process; exchanging it yields a random session id
 * (delivered as an HttpOnly cookie) plus a per-session CSRF token. Nothing is
 * persisted: killing the process invalidates every session.
 */
export class SessionManager {
  private readonly bootstrap: string;
  private bootstrapUsed = false;
  private readonly bootstrapExpiresAt: number;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly sessionTtlMs: number;
  private readonly now: () => number;

  constructor(opts: SessionManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.bootstrap = newSecret();
    this.bootstrapExpiresAt = this.now() + (opts.bootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS);
    this.sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  /** Read once by the CLI/dev entry to build the browser URL. */
  get bootstrapToken(): string {
    return this.bootstrap;
  }

  /**
   * Exchanges the single-use bootstrap token for a new session. Returns null
   * for a wrong, expired, or already-used token — callers must not learn
   * which of the three it was.
   */
  exchangeBootstrap(token: string): { sessionId: string; csrfToken: string } | null {
    if (this.bootstrapUsed || this.now() > this.bootstrapExpiresAt) {
      return null;
    }
    if (!secretsEqual(this.bootstrap, token)) {
      return null;
    }
    this.bootstrapUsed = true;
    const sessionId = newSecret();
    const csrfToken = newSecret();
    this.sessions.set(sessionId, { csrfToken, expiresAt: this.now() + this.sessionTtlMs });
    return { sessionId, csrfToken };
  }

  /**
   * Validates a session id from the cookie. A hit refreshes the sliding
   * expiry and returns the session's CSRF token; a miss returns null.
   */
  validateSession(sessionId: string | undefined): { csrfToken: string } | null {
    if (sessionId === undefined || sessionId === "") {
      return null;
    }
    const record = this.sessions.get(sessionId);
    if (record === undefined) {
      return null;
    }
    if (this.now() > record.expiresAt) {
      this.sessions.delete(sessionId);
      return null;
    }
    record.expiresAt = this.now() + this.sessionTtlMs;
    return { csrfToken: record.csrfToken };
  }

  /** Constant-time CSRF check for an already-validated session. */
  validateCsrf(sessionId: string, provided: string | undefined): boolean {
    const record = this.sessions.get(sessionId);
    if (record === undefined || provided === undefined) {
      return false;
    }
    return secretsEqual(record.csrfToken, provided);
  }
}
