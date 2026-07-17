import { createAppContext } from "../core/storage/app-context.js";
import { buildServer, listenLocalOnly } from "./app.js";
import { loopbackOrigins } from "./security/local-only.js";
import { BOOTSTRAP_FRAGMENT_PARAM } from "./security/sessions.js";

// Kept in sync with the Vite proxy via AGENT_SKILL_HUB_API_PORT (vite.config.ts).
const port = Number(process.env["AGENT_SKILL_HUB_API_PORT"] ?? "4317");
const VITE_PORT = 5173;

const context = createAppContext();
// Phase 6 §3.2: dev allows exactly the API origin and the explicit Vite
// origin — no other localhost port. The browser talks to Vite, which proxies
// /api/v1 here, so requests arrive with the Vite page's Origin header.
const app = await buildServer({
  context,
  logger: true,
  security: {
    allowedOrigins: [...loopbackOrigins(port), ...loopbackOrigins(VITE_PORT)],
  },
});
try {
  const address = await listenLocalOnly(app, port);
  app.log.info(`agent-skill-hub API (dev) listening on ${address}`);
  app.log.info("UI dev server: http://127.0.0.1:5173 (Vite proxies /api here)");
  // The one-time session link must use the Vite origin, where the UI lives.
  // tsx watch restarts this process on server changes; sessions are in-memory,
  // so each restart prints a fresh link (console, deliberately not the logger).
  console.log("open this one-time dev session link:");
  console.log(
    `  http://127.0.0.1:${VITE_PORT}/#${BOOTSTRAP_FRAGMENT_PARAM}=${app.sessions.bootstrapToken}`,
  );
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
    app.log.error(
      `port ${port} is already in use. Set AGENT_SKILL_HUB_API_PORT to a free port ` +
        `and re-run pnpm dev (the Vite proxy follows the same variable).`,
    );
    process.exit(1);
  }
  throw error;
}
