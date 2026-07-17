#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createAppContext } from "../core/storage/app-context.js";
import { findPackageRoot } from "../core/packaging/package-root.js";
import { buildServer, listenLocalOnly, LOOPBACK_HOST } from "../server/app.js";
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

Options:
  --port <number>   Preferred port (default ${DEFAULT_PORT}; next free port on conflict)
  --no-open         Do not open the browser automatically
  --home <dir>      Override the home directory (testing/demos)
  -h, --help        Show this help
  -v, --version     Show the version

The server always binds to 127.0.0.1. Binding to other interfaces is not supported.
Commands planned for later phases: scan, doctor, export.`);
}

async function runStart(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: "string" },
      open: { type: "boolean", default: true },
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
  const app = await buildServer({ context, logger: false, serveStatic: true });
  const chosenPort = await findAvailablePort(port, LOOPBACK_HOST);
  const address = await listenLocalOnly(app, chosenPort);
  if (chosenPort !== port) {
    console.log(`port ${port} is busy; using ${chosenPort} instead`);
  }
  console.log(`agent-skill-hub ${packageVersion()}`);
  console.log(`listening on ${address} (localhost only)`);
  console.log("press Ctrl+C to stop");

  const shutdown = () => {
    void app.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (values.open) {
    openBrowser(address);
  }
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
} else if (command === "help") {
  printHelp();
} else if (command === "version") {
  console.log(packageVersion());
} else {
  console.error(`unknown command: ${command} (planned for a later phase?)`);
  printHelp();
  process.exitCode = 1;
}
