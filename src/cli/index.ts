#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadBuiltinPlatforms } from "../core/platform-registry/load-builtin.js";
import { PlatformRegistry } from "../core/platform-registry/registry.js";
import { runScan } from "../core/scanner/scan.js";
import { SkillMdCache } from "../core/scanner/skill-md-cache.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { ApprovedRootStore } from "../core/storage/approved-roots.js";
import { ConfigStore } from "../core/storage/config-store.js";
import { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import { createAppContext } from "../core/storage/app-context.js";
import { findPackageRoot } from "../core/packaging/package-root.js";
import { buildServer, listenLocalOnly, LOOPBACK_HOST } from "../server/app.js";
import { loopbackOrigins } from "../server/security/local-only.js";
import { BOOTSTRAP_FRAGMENT_PARAM } from "../server/security/sessions.js";
import { findAvailablePort } from "./find-port.js";
import { openBrowser } from "./open-browser.js";

const DEFAULT_PORT = 4317;

function packageVersion(): string {
  const packageJsonPath = path.join(findPackageRoot(import.meta.url), "package.json");
  const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as { version?: string };
  return parsed.version ?? "unknown";
}

function printHelp(): void {
  console.log(`agent-skill-hub — local hub for browsing Agent Skills

Usage:
  agent-skill-hub [start] [options]
  agent-skill-hub scan [options]

start options:
  --port <number>   Preferred port (default ${DEFAULT_PORT}; next free port on conflict)
  --no-open         Do not open the browser automatically
  --watch           Debounce file changes in scanned roots into automatic rescans
  --home <dir>      Override the home directory (testing/demos)

scan options:
  --home <dir>      Override the home directory (testing/demos)

Other:
  -h, --help        Show this help
  -v, --version     Show the version

The server always binds to 127.0.0.1. Binding to other interfaces is not supported.
Commands planned for later phases: doctor, export.`);
}

async function runScanCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { home: { type: "string" } },
    strict: true,
  });
  const context = createAppContext({ homeDir: values.home });
  const customStore = new CustomPlatformStore(context.customPlatformsFile);
  const registry = new PlatformRegistry(
    loadBuiltinPlatforms(),
    (await customStore.load()).platforms,
  );
  const config = (await new ConfigStore(context.configFile).load()).config;
  const approvedRoots = new ApprovedRootStore(context.approvedRootsFile, context.homeDir, context.os);
  await approvedRoots.load();
  const cache = await SkillMdCache.load(context.skillMdCacheFile);

  const snapshot = await runScan({
    context,
    platformDefs: registry.listAll(),
    projects: config.projects,
    approvedRoots: approvedRoots.list(),
    cache,
  });
  await new SnapshotStore(context.snapshotsDir).save(snapshot);
  await cache.save();

  const { stats } = snapshot;
  console.log(`scan ${snapshot.scanId} finished in ${stats.durationMs}ms`);
  console.log(
    `roots: ${stats.rootsScanned}/${stats.rootsResolved} scanned · ` +
      `skills: ${stats.groupCount} groups, ${stats.variantCount} variants, ` +
      `${stats.instanceCount} instances · ${stats.observationCount} platform observations`,
  );
  console.log(
    `issues: ${stats.issueCount} · cache: ${stats.hashCacheHits} hits / ${stats.hashCacheMisses} misses`,
  );
  console.log(`snapshot: ${path.join(context.snapshotsDir, "current.json")}`);
}

async function runStart(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      open: { type: "boolean", default: true },
      watch: { type: "boolean", default: false },
      home: { type: "string" },
    },
    allowNegative: true,
    strict: true,
  });

  let port = DEFAULT_PORT;
  if (values.port !== undefined) {
    port = Number.parseInt(values.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error(`invalid --port value: ${values.port}`);
      process.exitCode = 1;
      return;
    }
  }

  const context = createAppContext({ homeDir: values.home });
  // Phase 6 §3.2: pick the port first so the server can be configured with
  // its exact production origin instead of trusting every localhost port.
  const chosenPort = await findAvailablePort(port, LOOPBACK_HOST);
  const app = await buildServer({
    context,
    logger: false,
    serveStatic: true,
    autoWatch: values.watch,
    security: { allowedOrigins: loopbackOrigins(chosenPort) },
  });
  const address = await listenLocalOnly(app, chosenPort);
  if (chosenPort !== port) {
    console.log(`port ${port} is busy; using ${chosenPort} instead`);
  }
  console.log(`agent-skill-hub ${packageVersion()}`);
  console.log(`listening on ${address} (localhost only)`);
  if (values.watch) {
    console.log("automatic rescans enabled for discovered roots (--watch)");
  }
  console.log("press Ctrl+C to stop");

  const shutdown = () => {
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Phase 6 §3.1: the single-use bootstrap token travels in the URL fragment,
  // which never appears in HTTP requests or server logs. It is either handed
  // to the browser or, with --no-open, printed exactly once.
  const bootstrapUrl = `${address}/#${BOOTSTRAP_FRAGMENT_PARAM}=${app.sessions.bootstrapToken}`;
  if (values.open) {
    console.log("opening the browser with a one-time session link...");
    console.log("(if no browser opens, restart with --no-open to print the link instead)");
    openBrowser(bootstrapUrl);
  } else {
    console.log("open this one-time link to start your session (valid ~15 minutes):");
    console.log(`  ${bootstrapUrl}`);
  }

  // Initial scan (plan §12.3): kicked off in the background so the UI is
  // reachable immediately; results land in the snapshot when done. This is a
  // direct service call — HTTP scans require the browser session.
  console.log("running initial scan...");
  void app.scanService
    .scan()
    .then((snapshot) => {
      console.log(
        `initial scan done: ${snapshot.stats.instanceCount} instances across ` +
          `${snapshot.stats.rootsScanned} roots (${snapshot.stats.durationMs}ms)`,
      );
    })
    .catch((error: unknown) => {
      console.error("initial scan failed:", error);
    });
}

const [command, ...rest] = process.argv.slice(2);
if (command === undefined || command === "start" || command.startsWith("-")) {
  const argv = command === undefined || command === "start" ? rest : [command, ...rest];
  if (argv.includes("-h") || argv.includes("--help")) {
    printHelp();
  } else if (argv.includes("-v") || argv.includes("--version")) {
    console.log(packageVersion());
  } else {
    await runStart(argv);
  }
} else if (command === "scan") {
  await runScanCommand(rest);
} else if (command === "help") {
  printHelp();
} else if (command === "version") {
  console.log(packageVersion());
} else {
  console.error(`unknown command: ${command} (planned for a later phase?)`);
  printHelp();
  process.exitCode = 1;
}
