import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { SessionStatusResponse } from "../../shared/contracts/session.js";
import { parseCookieHeader, serializeSessionCookie } from "./cookies.js";
import { SESSION_COOKIE_NAME, type SessionManager } from "./sessions.js";

const exchangeBodySchema = z.strictObject({ token: z.string().min(1) });

/**
 * The unauthenticated surface is deliberately tiny (Phase 6 §3.1): static UI
 * assets, health, the bootstrap exchange, and the session status probe.
 * Every other /api route requires a valid session cookie.
 */
function isExemptFromSession(method: string, url: string): boolean {
  const path = url.split("?", 1)[0] ?? url;
  if (!path.startsWith("/api/")) {
    return true; // static assets and the SPA shell stay reachable
  }
  if (method === "GET" && path === "/api/v1/health") {
    return true;
  }
  if (method === "POST" && path === "/api/v1/session/exchange") {
    return true;
  }
  if (method === "GET" && path === "/api/v1/session") {
    return true; // the route answers 200/401 itself — it IS the status probe
  }
  return false;
}

export function sessionIdFromRequest(request: FastifyRequest): string | undefined {
  return parseCookieHeader(request.headers.cookie).get(SESSION_COOKIE_NAME);
}

async function sendUnauthorized(reply: FastifyReply): Promise<void> {
  await reply.code(401).send({
    error: "unauthorized",
    message: "no valid local session; open the URL printed by the agent-skill-hub CLI",
  });
}

export function registerSessionGate(app: FastifyInstance, sessions: SessionManager): void {
  app.addHook("onRequest", async (request, reply) => {
    if (isExemptFromSession(request.method, request.url)) {
      return undefined;
    }
    const session = sessions.validateSession(sessionIdFromRequest(request));
    if (session === null) {
      await sendUnauthorized(reply);
      return reply;
    }
    return undefined;
  });

  app.post("/api/v1/session/exchange", async (request, reply) => {
    const parsed = exchangeBodySchema.safeParse(request.body);
    if (!parsed.success) {
      await reply.code(400).send({
        error: "invalid-body",
        message: "exchange payload failed validation",
      });
      return;
    }
    const exchanged = sessions.exchangeBootstrap(parsed.data.token);
    if (exchanged === null) {
      // Wrong, expired, and replayed tokens are indistinguishable on purpose.
      await reply.code(403).send({
        error: "invalid-bootstrap",
        message: "bootstrap token is invalid, expired, or already used; restart the server",
      });
      return;
    }
    await reply
      .header("set-cookie", serializeSessionCookie(SESSION_COOKIE_NAME, exchanged.sessionId))
      .send({
        authenticated: true,
        csrfToken: exchanged.csrfToken,
      } satisfies SessionStatusResponse);
  });

  app.get("/api/v1/session", async (request, reply) => {
    const session = sessions.validateSession(sessionIdFromRequest(request));
    if (session === null) {
      await sendUnauthorized(reply);
      return undefined;
    }
    return { authenticated: true, csrfToken: session.csrfToken } satisfies SessionStatusResponse;
  });
}
