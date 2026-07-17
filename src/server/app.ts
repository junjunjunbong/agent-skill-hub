import fs from "node:fs";
import path from "node:path";
import fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { loadBuiltinPlatforms } from "../core/platform-registry/load-builtin.js";
import { PlatformRegistry } from "../core/platform-registry/registry.js";
import { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import { findPackageRoot } from "../core/packaging/package-root.js";
import type { AppContext } from "../core/storage/app-context.js";
import { registerLocalOnlyGuard } from "./security/local-only.js";
import { registerPlatformRoutes } from "./routes/platforms.js";
import { registerCustomPlatformRoutes } from "./routes/custom-platforms.js";
import type { ServerState } from "./state.js";

export interface BuildServerOptions {
  context: AppContext;
  logger?: boolean;
  /** Serve the built UI from dist/web (production mode). Dev mode uses Vite instead. */
  serveStatic?: boolean;
}

export async function buildServer(opts: BuildServerOptions): Promise<FastifyInstance> {
  const app = fastify({ logger: opts.logger ?? false });
  registerLocalOnlyGuard(app);

  const customStore = new CustomPlatformStore(opts.context.customPlatformsFile);
  const loaded = await customStore.load();
  if (loaded.recoveredFromCorruption) {
    app.log.warn(
      { file: opts.context.customPlatformsFile },
      "custom platform file was corrupted; backed it up and restored defaults",
    );
  }
  const state: ServerState = {
    context: opts.context,
    registry: new PlatformRegistry(loadBuiltinPlatforms(), loaded.platforms),
    customStore,
  };

  app.get("/api/v1/health", async () => ({
    status: "ok",
    name: "agent-skill-hub",
    os: opts.context.os,
  }));
  registerPlatformRoutes(app, state);
  registerCustomPlatformRoutes(app, state);

  if (opts.serveStatic === true) {
    const webRoot = path.join(findPackageRoot(import.meta.url), "dist", "web");
    if (fs.existsSync(path.join(webRoot, "index.html"))) {
      await app.register(fastifyStatic, { root: webRoot });
      // SPA fallback: unknown non-API GET paths render the UI shell.
      app.setNotFoundHandler(async (request, reply) => {
        if (request.method === "GET" && !request.url.startsWith("/api/")) {
          return reply.sendFile("index.html");
        }
        return reply.code(404).send({ error: "not-found", message: "no such route" });
      });
    } else {
      app.log.warn({ webRoot }, "dist/web not found; serving API only (run pnpm build)");
    }
  }

  return app;
}

/** The server binds to 127.0.0.1 only; 0.0.0.0 is not supported (plan §14.1). */
export const LOOPBACK_HOST = "127.0.0.1";

export async function listenLocalOnly(app: FastifyInstance, port: number): Promise<string> {
  return app.listen({ host: LOOPBACK_HOST, port });
}
