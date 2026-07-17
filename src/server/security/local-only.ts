import type { FastifyInstance } from "fastify";

// Host must be a loopback name: blocks DNS-rebinding pages that resolve a
// public name to 127.0.0.1 (plan §14.1). Origin, when a browser sends one,
// must exactly match one of the origins this server instance was configured
// to serve (Phase 6 §3.2) — merely being another localhost port is no longer
// enough, so other local pages and processes cannot script this API.
// CORS stays disabled — there is deliberately no Access-Control-Allow-Origin.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

/** The two loopback names browsers reach a 127.0.0.1-bound port by. */
export function loopbackOrigins(port: number): string[] {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

export interface LocalOnlyGuardOptions {
  /**
   * Exact origins allowed to send an Origin header. Requests without an
   * Origin header (same-origin GETs, curl) pass this guard — the session
   * and CSRF layers still apply to them.
   */
  allowedOrigins: readonly string[];
}

export function registerLocalOnlyGuard(
  app: FastifyInstance,
  opts: LocalOnlyGuardOptions,
): void {
  const allowed = new Set(opts.allowedOrigins.map((origin) => origin.toLowerCase()));
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host;
    if (host === undefined || !LOCAL_HOST.test(host)) {
      await reply.code(403).send({
        error: "forbidden-host",
        message: "agent-skill-hub only accepts requests addressed to localhost",
      });
      return reply;
    }
    const origin = request.headers.origin;
    if (origin !== undefined && !allowed.has(origin.toLowerCase())) {
      await reply.code(403).send({
        error: "forbidden-origin",
        message: "cross-origin requests are not allowed",
      });
      return reply;
    }
    return undefined;
  });
}
