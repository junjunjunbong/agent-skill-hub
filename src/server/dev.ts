import { createAppContext } from "../core/storage/app-context.js";
import { buildServer, listenLocalOnly } from "./app.js";

// Kept in sync with the Vite proxy via AGENT_SKILL_HUB_API_PORT (vite.config.ts).
const port = Number(process.env["AGENT_SKILL_HUB_API_PORT"] ?? "4317");

const context = createAppContext();
const app = await buildServer({ context, logger: true });
try {
  const address = await listenLocalOnly(app, port);
  app.log.info(`agent-skill-hub API (dev) listening on ${address}`);
  app.log.info("UI dev server: http://127.0.0.1:5173 (Vite proxies /api here)");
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
