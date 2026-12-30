import fs from "node:fs";
import path from "node:path";
import fastify, { type FastifyError, type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import { CatalogService } from "../core/catalog/service.js";
import { loadBuiltinPlatforms } from "../core/platform-registry/load-builtin.js";
import { PlatformRegistry } from "../core/platform-registry/registry.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { ConfigStore } from "../core/storage/config-store.js";
import { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import { ApprovedRootStore } from "../core/storage/approved-roots.js";
import { ProjectsManager } from "../core/storage/projects.js";
import { PromptHistoryStore } from "../core/storage/prompt-history.js";
import { OperationJournal, OperationService } from "../core/operations/index.js";
import { PermissionPolicyStore } from "../core/policy/permissions.js";
import { findPackageRoot } from "../core/packaging/package-root.js";
import type { AppContext } from "../core/storage/app-context.js";
import { registerLocalOnlyGuard } from "./security/local-only.js";
import { registerMutationGuard } from "./security/mutation-guard.js";
import { buildLoggerOptions, createHomeMasker } from "./security/sanitize.js";
import { registerSessionGate } from "./security/session-gate.js";
import { SessionManager, type SessionManagerOptions } from "./security/sessions.js";
import { registerPlatformRoutes } from "./routes/platforms.js";
import { registerCustomPlatformRoutes } from "./routes/custom-platforms.js";
import { registerScanRoutes } from "./routes/scans.js";
import { registerInventoryRoutes } from "./routes/inventory.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerApprovedRootRoutes } from "./routes/approved-roots.js";
import { registerProblemRoutes } from "./routes/problems.js";
import { registerChangeRoutes } from "./routes/changes.js";
import { registerPromptRoutes } from "./routes/prompts.js";
import { registerOperationRoutes } from "./routes/operations.js";
import { registerPermissionRoutes } from "./routes/permissions.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { ScanService } from "./scan-service.js";
import { AutoRescanController } from "./auto-rescan.js";
import type { ServerState } from "./state.js";

export interface BuildServerOptions {
  context: AppContext;
  logger?: boolean;
  /** Test-only: capture the sanitized log output. */
  loggerStream?: NodeJS.WritableStream;
  /** Serve the built UI from dist/web (production mode). Dev mode uses Vite instead. */
  serveStatic?: boolean;
  /** Debounced automatic rescans for existing roots (`start --watch`). */
  autoWatch?: boolean;
  security?: {
    /**
     * Exact origins this instance serves (Phase 6 §3.2). The CLI passes the
     * chosen port's loopback origins; dev adds the Vite origin. Default is
     * an empty allowlist: only Origin-less (non-browser) requests pass.
     */
    allowedOrigins?: readonly string[];
    /** Session/bootstrap TTL overrides for tests. */
    sessions?: SessionManagerOptions;
  };
}

/**
 * Defense in depth for the UI: skill content is untrusted, so even if some
 * reached the page as markup it could not load remote resources, run inline
 * script, or be framed. Inline styles stay allowed for virtualized lists.
 */
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; connect-src 'self'; script-src 'self'; " +
    "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; " +
    "frame-ancestors 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
} as const;

declare module "fastify" {
  interface FastifyInstance {
    /** Bootstrap/session state for the CLI and dev entrypoints. */
    sessions: SessionManager;
    /** Direct scan access for the CLI's initial scan (bypasses no guards — it is not HTTP). */
    scanService: ScanService;
  }
}

export async function buildServer(opts: BuildServerOptions): Promise<FastifyInstance> {
  // Phase 6 §3.4: one shared sanitation policy — the logger masks the home
  // directory and redacts secret-bearing fields on every log call.
  const mask = await createHomeMasker(opts.context.homeDir);
  const app = fastify({
    logger: opts.logger === true ? buildLoggerOptions(mask, opts.loggerStream) : false,
  });

  // Client-facing errors carry a stable code and a safe description only —
  // never a stack, token, cookie, or full user path (Phase 6 §3.4). Expected
  // framework 4xx errors (bad JSON, oversized body) keep their static
  // messages; everything else becomes an opaque 500.
  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 500) {
      request.log.error({ err: error }, "request failed");
      await reply.code(500).send({
        error: "internal-error",
        message: "unexpected server error; details are in the server log",
      });
      return;
    }
    await reply.code(statusCode).send({
      error: error.code ?? "bad-request",
      message: error.message,
    });
  });

  // Registered before the guards and the static plugin so refusals, errors and
  // UI assets carry the headers too.
  app.addHook("onSend", async (_request, reply) => {
    reply.headers(SECURITY_HEADERS);
  });

  registerLocalOnlyGuard(app, { allowedOrigins: opts.security?.allowedOrigins ?? [] });
  const sessions = new SessionManager(opts.security?.sessions);
  app.decorate("sessions", sessions);
  // Guard order is a security contract (Phase 6 §3.2): origin (403) before
  // session (401) before CSRF (403) — a foreign page never learns whether a
  // session exists, and CSRF only judges already-authenticated requests.
  registerSessionGate(app, sessions);
  registerMutationGuard(app, sessions);

  const customStore = new CustomPlatformStore(opts.context.customPlatformsFile);
  const loaded = await customStore.load();
  if (loaded.recoveredFromCorruption) {
    app.log.warn(
      { file: opts.context.customPlatformsFile },
      "custom platform file was corrupted; backed it up and restored defaults",
    );
  }
  const registry = new PlatformRegistry(loadBuiltinPlatforms(), loaded.platforms);

  const configStore = new ConfigStore(opts.context.configFile);
  const configLoaded = await configStore.load();
  if (configLoaded.recoveredFromCorruption) {
    app.log.warn(
      { file: opts.context.configFile },
      "config file was corrupted; backed it up and restored defaults",
    );
  }
  const projects = new ProjectsManager(configStore, configLoaded.config, opts.context.os);
  const approvedRoots = new ApprovedRootStore(
    opts.context.approvedRootsFile,
    opts.context.homeDir,
    opts.context.os,
  );
  const approvedRootsLoaded = await approvedRoots.load();
  if (approvedRootsLoaded.recoveredFromCorruption) {
    app.log.warn(
      { file: opts.context.approvedRootsFile },
      "approved roots file was corrupted; backed it up and restored an empty list",
    );
  }
  const promptHistory = new PromptHistoryStore(opts.context.promptHistoryFile);
  const promptHistoryLoaded = await promptHistory.init();
  if (promptHistoryLoaded.recoveredFromCorruption) {
    app.log.warn(
      { file: opts.context.promptHistoryFile },
      "prompt history was corrupted; backed it up and restored an empty history",
    );
  }

  const permissions = new PermissionPolicyStore(opts.context.permissionsFile, {
    homeDir: opts.context.homeDir,
    os: opts.context.os,
  });
  // Scans and the catalog need each other: a scan asks the catalog what is
  // managed, and an import looks its instance up in the current snapshot, which
  // is only read once a request comes in.
  const catalog = new CatalogService({
    context: opts.context,
    permissions,
    projects,
    approvedRoots,
    getSnapshot: () => scans.getCurrent(),
  });
  const journal = new OperationJournal(opts.context);
  const scans: ScanService = new ScanService({
    context: opts.context,
    registry,
    projects,
    approvedRoots,
    snapshots: new SnapshotStore(opts.context.snapshotsDir),
    catalog,
    journal,
  });
  // Serve the last persisted snapshot right away after a restart (plan §19).
  await scans.init();
  app.decorate("scanService", scans);

  let autoRescan: AutoRescanController | null = null;
  let unsubscribeAutoRescan: (() => void) | null = null;
  if (opts.autoWatch === true) {
    autoRescan = new AutoRescanController(() => scans.scan(), {
      onError: (error) => app.log.warn({ error }, "automatic rescan watcher failed"),
    });
    unsubscribeAutoRescan = scans.subscribe((snapshot) => autoRescan?.updateSnapshot(snapshot));
    const current = scans.getCurrent();
    if (current !== null) {
      autoRescan.updateSnapshot(current);
    }
    app.addHook("onClose", async () => {
      unsubscribeAutoRescan?.();
      autoRescan?.close();
    });
  }

  const operations = new OperationService({
    context: opts.context,
    journal,
    permissions,
    projects,
    approvedRoots,
    getSnapshot: () => scans.getCurrent(),
    catalog,
  });

  // Only reported: resolving them changes files, which takes a decision.
  try {
    const { suspended, corruptedFiles, pendingOperations } = await journal.inspectHealth();
    if (suspended || pendingOperations.length > 0) {
      app.log.warn(
        {
          corruptedRecords: corruptedFiles.length,
          pendingOperations: pendingOperations.map(({ operationId, state }) => ({
            operationId,
            state,
          })),
        },
        "the operation journal needs attention; run: agent-skill-hub journal --recover --confirm",
      );
    }
  } catch (error) {
    app.log.warn({ err: error }, "the operation journal could not be read");
  }

  const state: ServerState = {
    context: opts.context,
    registry,
    customStore,
    projects,
    approvedRoots,
    promptHistory,
    scans,
    operations,
    permissions,
    catalog,
  };

  app.get("/api/v1/health", async () => ({
    status: "ok",
    name: "agent-skill-hub",
    os: opts.context.os,
  }));
  registerPlatformRoutes(app, state);
  registerCustomPlatformRoutes(app, state);
  registerScanRoutes(app, state);
  registerInventoryRoutes(app, state);
  registerProjectRoutes(app, state);
  registerApprovedRootRoutes(app, state);
  registerProblemRoutes(app, state);
  registerChangeRoutes(app, state);
  registerPromptRoutes(app, state);
  registerOperationRoutes(app, state);
  registerPermissionRoutes(app, state);
  registerCatalogRoutes(app, state);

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
