import type { FastifyInstance } from "fastify";
import { sessionIdFromRequest } from "./session-gate.js";
import { CSRF_HEADER_NAME, type SessionManager } from "./sessions.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF and content-type guard for every state-changing API request
 * (Phase 6 §3.2). Runs after the session gate, so a request reaching this
 * hook already carries a valid session cookie; here it must additionally
 * prove it came from our page (the per-session CSRF header, which foreign
 * pages cannot set) and carry an explicit JSON content type (which HTML
 * forms cannot produce). Scans and prompt previews write local state, so
 * they are deliberately not exempt; only the session exchange is, because
 * it is the step that issues the CSRF token in the first place.
 */
export function registerMutationGuard(app: FastifyInstance, sessions: SessionManager): void {
  app.addHook("onRequest", async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) {
      return undefined;
    }
    const path = request.url.split("?", 1)[0] ?? request.url;
    if (!path.startsWith("/api/")) {
      return undefined;
    }
    if (request.method === "POST" && path === "/api/v1/session/exchange") {
      return undefined;
    }

    const sessionId = sessionIdFromRequest(request);
    const csrfHeader = request.headers[CSRF_HEADER_NAME];
    const provided = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
    if (sessionId === undefined || !sessions.validateCsrf(sessionId, provided)) {
      await reply.code(403).send({
        error: "invalid-csrf",
        message: `state-changing requests require the ${CSRF_HEADER_NAME} header for this session`,
      });
      return reply;
    }

    const contentType = request.headers["content-type"];
    if (contentType === undefined || !contentType.toLowerCase().startsWith("application/json")) {
      await reply.code(415).send({
        error: "unsupported-media-type",
        message: "state-changing requests must send application/json",
      });
      return reply;
    }
    return undefined;
  });
}
