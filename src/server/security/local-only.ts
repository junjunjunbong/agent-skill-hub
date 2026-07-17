import type { FastifyInstance } from "fastify";

// Host must be a loopback name: blocks DNS-rebinding pages that resolve a
// public name to 127.0.0.1 (plan §14.1). Origin, when a browser sends one,
// must be a local origin: blocks cross-site requests from other pages.
// CORS stays disabled — there is deliberately no Access-Control-Allow-Origin.
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export function registerLocalOnlyGuard(app: FastifyInstance): void {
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
    if (origin !== undefined && !LOCAL_ORIGIN.test(origin)) {
      await reply.code(403).send({
        error: "forbidden-origin",
        message: "cross-origin requests are not allowed",
      });
      return reply;
    }
    return undefined;
  });
}
