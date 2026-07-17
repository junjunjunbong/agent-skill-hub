import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";

export type Inject = (opts: InjectOptions) => Promise<LightMyRequestResponse>;

export interface AuthedHeaders {
  cookie: string;
  "x-agent-skill-hub-csrf": string;
  [key: string]: string;
}

/**
 * Performs the real bootstrap exchange against a freshly built server and
 * returns the headers an authenticated browser would send: the session
 * cookie plus the per-session CSRF token. Tests spread these into inject
 * calls — there is deliberately no way to bypass the gate.
 */
export async function authenticate(app: FastifyInstance): Promise<AuthedHeaders> {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/session/exchange",
    payload: { token: app.sessions.bootstrapToken },
  });
  if (response.statusCode !== 200) {
    throw new Error(`bootstrap exchange failed in test setup: ${response.statusCode}`);
  }
  const setCookie = response.headers["set-cookie"];
  const cookieLine = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const cookiePair = cookieLine?.split(";", 1)[0];
  if (cookiePair === undefined) {
    throw new Error("bootstrap exchange set no session cookie");
  }
  const { csrfToken } = response.json() as { csrfToken: string };
  return { cookie: cookiePair, "x-agent-skill-hub-csrf": csrfToken };
}

/**
 * Authenticates once and returns an inject function that sends every request
 * as that browser session (cookie + CSRF header). Functional specs use this;
 * the unauthenticated/foreign-origin surface is covered by
 * server-session.spec.ts and server-security.spec.ts.
 */
export async function authedInject(app: FastifyInstance): Promise<Inject> {
  const auth = await authenticate(app);
  return (opts) =>
    app.inject({
      ...opts,
      headers: { ...auth, ...(opts.headers as Record<string, string> | undefined) },
    });
}
