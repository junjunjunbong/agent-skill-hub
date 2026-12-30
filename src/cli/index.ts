#!/usr/bin/env node
import "./suppress-sqlite-warning.js";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { FileLockTimeoutError, writeFileAtomic } from "../core/storage/atomic.js";
import {
  exportPlanJson,
  JournalError,
  operationKindSchema,
  OperationJournal,
  OperationService,
  OperationServiceError,
} from "../core/operations/index.js";
import { loadBuiltinPlatforms } from "../core/platform-registry/load-builtin.js";
import { PlatformRegistry } from "../core/platform-registry/registry.js";
import {
  ALL_OPERATION_PERMISSIONS,
  isValidOperationPermission,
  MAX_GRANT_NOTE_LENGTH,
  PermissionPolicyError,
  PermissionPolicyStore,
  type PermissionGrant,
} from "../core/policy/permissions.js";
import { runScan } from "../core/scanner/scan.js";
import { SkillMdCache } from "../core/scanner/skill-md-cache.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { ApprovedRootStore } from "../core/storage/approved-roots.js";
import { ConfigStore } from "../core/storage/config-store.js";
import { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import { createAppContext, type AppContext } from "../core/storage/app-context.js";
import { ProjectsManager } from "../core/storage/projects.js";
import { findPackageRoot } from "../core/packaging/package-root.js";
import { buildServer, listenLocalOnly, LOOPBACK_HOST } from "../server/app.js";
import { loopbackOrigins } from "../server/security/local-only.js";
import { BOOTSTRAP_FRAGMENT_PARAM } from "../server/security/sessions.js";
import type { OperationExecutionResult, OperationPlan } from "../shared/contracts/operations.js";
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
  agent-skill-hub plan --kind <kind> [options]
  agent-skill-hub apply --plan <file> --digest <planDigest> --confirm [options]
  agent-skill-hub rollback <operationId> --confirm [options]
  agent-skill-hub journal [options]
  agent-skill-hub permissions list [options]
  agent-skill-hub permissions grant --root <dir> --permission <p> --confirm [options]
  agent-skill-hub permissions revoke <grantId> --confirm [options]

start options:
  --port <number>   Preferred port (default ${DEFAULT_PORT}; next free port on conflict)
  --no-open         Do not open the browser automatically
  --watch           Debounce file changes in scanned roots into automatic rescans
  --home <dir>      Override the home directory (testing/demos)

scan options:
  --home <dir>      Override the home directory (testing/demos)

plan options (a dry run: nothing is changed):
  --kind <kind>     archive, unlink-symlink, remove-broken-symlink or restore
  --instance <id>   Target from the latest scan; repeat for several
  --restore-op <id> Journaled operation to restore (with --kind restore)
  --out <file>      Write the plan here instead of to standard output
  --home <dir>      Override the home directory (testing/demos)

apply options:
  --plan <file>     Plan written by the plan command; it expires after a few minutes
  --digest <hash>   Plan digest printed by the plan command, exactly as shown
  --confirm         Required; without it nothing is changed
  --home <dir>      Override the home directory (testing/demos)

rollback options:
  --confirm         Required; without it nothing is changed
  --home <dir>      Override the home directory (testing/demos)

journal options:
  --recover         Resolve operations that were interrupted
  --quarantine <f>  Move a corrupted journal record aside, by its reported file name
  --confirm         Required with --quarantine; without it nothing is moved
  --home <dir>      Override the home directory (testing/demos)

permissions options (what plan, apply and rollback may do, and where):
  --root <dir>      Absolute directory to grant on; one grant per directory
  --permission <p>  Permission to grant; repeat for several:
                    ${ALL_OPERATION_PERMISSIONS.slice(0, 4).join(", ")},
                    ${ALL_OPERATION_PERMISSIONS.slice(4).join(", ")}
  --note <text>     Reminder stored with the grant (at most ${MAX_GRANT_NOTE_LENGTH} characters)
  --confirm         Required to grant or revoke; without it nothing is changed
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
  const approvedRoots = new ApprovedRootStore(
    context.approvedRootsFile,
    context.homeDir,
    context.os,
  );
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

function openPermissions({ permissionsFile, homeDir, os }: AppContext): PermissionPolicyStore {
  return new PermissionPolicyStore(permissionsFile, { homeDir, os });
}

/** The service the HTTP API uses, over the same files. */
async function openOperations(homeDir: string | undefined): Promise<OperationService> {
  const context = createAppContext({ homeDir });
  const configStore = new ConfigStore(context.configFile);
  const approvedRoots = new ApprovedRootStore(
    context.approvedRootsFile,
    context.homeDir,
    context.os,
  );
  await approvedRoots.load();
  const snapshots = new SnapshotStore(context.snapshotsDir);
  return new OperationService({
    context,
    journal: new OperationJournal(context),
    permissions: openPermissions(context),
    projects: new ProjectsManager(configStore, (await configStore.load()).config, context.os),
    approvedRoots,
    getSnapshot: () => snapshots.loadCurrent(),
  });
}

/** Control characters (C0, DEL, C1), line separators and bidirectional overrides. */
const UNSAFE_IN_TERMINAL = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/**
 * One line of output with untrusted parts, such as names of scanned directories
 * or messages quoting them. Escape codes or line breaks in them could otherwise
 * forge what the user reads before confirming. Escaped, not dropped, because a
 * path that silently lost a character would name a different entry.
 */
function safeTerminalText(value: string): string {
  return value.replace(
    UNSAFE_IN_TERMINAL,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** A mistake in the command line, reported without a stack trace. */
class UsageError extends Error {}

/** Prints expected failures as one line; anything else is a bug and surfaces fully. */
async function runOperationCommand(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const isExpected =
      error instanceof UsageError ||
      error instanceof JournalError ||
      error instanceof OperationServiceError ||
      error instanceof PermissionPolicyError ||
      error instanceof FileLockTimeoutError ||
      String((error as NodeJS.ErrnoException).code).startsWith("ERR_PARSE_ARGS_");
    if (!isExpected) {
      throw error;
    }
    console.error(safeTerminalText((error as Error).message));
    process.exitCode = 1;
  }
}

function describePlan(plan: OperationPlan): string {
  return [
    `plan ${plan.planId}: ${plan.kind}, ${plan.riskLevel} risk`,
    ...plan.items.map((item) =>
      item.kind === "restore"
        ? `  ${item.backupPath} -> ${item.destinationPath}`
        : `  ${item.target.lexicalPath} (backup: ${item.backupPath})`,
    ),
    ...plan.warnings.map((warning) => `warning: ${warning}`),
    ...plan.blockers.map((blocker) => `blocked: ${blocker}`),
    `expires: ${plan.expiresAt}`,
    `digest: ${plan.planDigest}`,
  ]
    .map(safeTerminalText)
    .join("\n");
}

/**
 * The plan for standard output. JSON leaves DEL, C1 and bidirectional characters
 * as they are. They only occur inside strings, where the escape means the same,
 * so the plan and its digest stay valid.
 */
function printablePlanJson(plan: OperationPlan): string {
  return exportPlanJson(plan).split("\n").map(safeTerminalText).join("\n");
}

async function runPlanCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      kind: { type: "string" },
      instance: { type: "string", multiple: true },
      "restore-op": { type: "string" },
      out: { type: "string" },
      home: { type: "string" },
    },
    strict: true,
  });
  const kind = operationKindSchema.safeParse(values.kind);
  if (!kind.success) {
    throw new UsageError(`--kind must be one of: ${operationKindSchema.options.join(", ")}`);
  }
  const isRestore = kind.data === "restore";
  if (isRestore !== (values["restore-op"] !== undefined)) {
    throw new UsageError("--kind restore needs --restore-op, and no other kind takes it");
  }
  if (isRestore === (values.instance !== undefined)) {
    throw new UsageError("every kind except restore needs at least one --instance");
  }

  const operations = await openOperations(values.home);
  const plan = await operations.plan({
    kind: kind.data,
    selectedInstanceIds: values.instance,
    restoreOperationId: values["restore-op"],
  });
  if (values.out === undefined) {
    // Keeps standard output pure JSON, so it can be redirected to a file.
    process.stdout.write(printablePlanJson(plan));
    console.error(describePlan(plan));
  } else {
    await writeFileAtomic(path.resolve(values.out), exportPlanJson(plan), { mode: 0o600 });
    console.log(describePlan(plan));
    console.log(safeTerminalText(`written to ${values.out}; nothing was changed`));
  }
  if (plan.blockers.length > 0) {
    process.exitCode = 1;
  }
}

function reportResult(
  result: OperationExecutionResult,
  goal: OperationExecutionResult["state"],
): void {
  const { operationId, state, changedPaths, errors } = result;
  for (const { code, message } of errors) {
    console.error(safeTerminalText(`${code}: ${message}`));
  }
  if (state === "FAILED") {
    // A refusal is never journaled, so its id would lead nowhere.
    console.error("refused; nothing was changed");
  } else {
    console.log(`operation ${operationId}: ${state}`);
    for (const changedPath of changedPaths) {
      console.log(safeTerminalText(`  ${changedPath}`));
    }
  }
  if (state !== goal) {
    process.exitCode = 1;
  }
}

async function runApplyCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      plan: { type: "string" },
      digest: { type: "string" },
      confirm: { type: "boolean", default: false },
      home: { type: "string" },
    },
    strict: true,
  });
  if (values.plan === undefined || values.digest === undefined || !values.confirm) {
    throw new UsageError("apply needs --plan <file>, --digest <planDigest> and --confirm");
  }
  let plan: unknown;
  try {
    plan = JSON.parse(fs.readFileSync(values.plan, "utf8"));
  } catch (error) {
    throw new UsageError(`cannot read the plan ${values.plan}: ${(error as Error).message}`);
  }
  const operations = await openOperations(values.home);
  const result = await operations.apply({
    plan,
    expectedPlanDigest: values.digest,
    confirm: values.confirm,
  });
  reportResult(result, "COMMITTED");
}

async function runRollbackCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      confirm: { type: "boolean", default: false },
      home: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const [operationId, ...extra] = positionals;
  if (operationId === undefined || extra.length > 0 || !values.confirm) {
    throw new UsageError(
      "rollback needs exactly one operation id and --confirm; see the journal command",
    );
  }
  const operations = await openOperations(values.home);
  reportResult(await operations.rollback(operationId), "ROLLED_BACK");
}

async function runJournalCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      recover: { type: "boolean", default: false },
      quarantine: { type: "string" },
      confirm: { type: "boolean", default: false },
      home: { type: "string" },
    },
    strict: true,
  });
  if (values.quarantine !== undefined && !values.confirm) {
    throw new UsageError(
      "--quarantine moves a journal record aside, after which its operation can no longer be " +
        "undone here; add --confirm to do it",
    );
  }
  const operations = await openOperations(values.home);
  if (values.quarantine !== undefined) {
    const quarantinedPath = await operations.quarantineCorrupt(values.quarantine);
    console.log(safeTerminalText(`moved ${values.quarantine} aside to ${quarantinedPath}`));
  }
  if (values.recover) {
    const { actions, suspended } = await operations.recover();
    for (const { operationId, fromState, toState, note } of actions) {
      console.log(
        safeTerminalText(`recovered ${operationId}: ${fromState} -> ${toState} (${note})`),
      );
    }
    if (actions.length === 0 && !suspended) {
      console.log("nothing to recover");
    }
  }

  const [health, records] = [await operations.journalHealth(), await operations.listJournal()];
  for (const { operationId, kind, state, updatedAt, items } of records) {
    console.log(`${operationId}  ${updatedAt}  ${kind}  ${state}`);
    for (const { target } of items) {
      console.log(safeTerminalText(`  ${target.lexicalPath}`));
    }
  }
  if (records.length === 0) {
    console.log("no operations are journaled");
  }
  for (const { operationId, actionRequired } of health.pendingOperations) {
    console.error(safeTerminalText(`unfinished ${operationId}: ${actionRequired}`));
  }
  if (health.suspended) {
    console.error(
      safeTerminalText(
        `operations are suspended by corrupted journal records: ${health.corruptedFiles.join(", ")}`,
      ),
    );
    console.error("inspect them, then move each aside with: journal --quarantine <file> --confirm");
  }
  if (health.suspended || health.pendingOperations.length > 0) {
    process.exitCode = 1;
  }
}

/**
 * What a grant covers, one line each. The real path is what counts, so it is
 * shown whenever it is not the path the user typed.
 */
function describeGrant({ rootPath, realPath, permissions, note }: PermissionGrant): string[] {
  return [
    `  root: ${rootPath}`,
    ...(realPath === rootPath ? [] : [`  real path: ${realPath}`]),
    `  permissions: ${permissions.join(", ")}`,
    ...(note === undefined ? [] : [`  note: ${note}`]),
  ];
}

function printLines(lines: readonly string[]): void {
  console.log(lines.map(safeTerminalText).join("\n"));
}

async function runPermissionsListCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { home: { type: "string" } },
    strict: true,
  });
  const store = openPermissions(createAppContext({ homeDir: values.home }));
  const { policy, recoveredFromCorruption } = await store.load();
  if (recoveredFromCorruption) {
    console.error(
      "warning: permissions.json was corrupted and backed up; every grant has to be recreated",
    );
  }
  printLines([`policyVersion: ${policy.policyVersion}`]);
  for (const grant of policy.grants) {
    const { exists, repointed, liveRealPath } = await store.toDto(grant);
    printLines([
      `${grant.id}  ${grant.grantedAt}`,
      ...describeGrant(grant),
      `  exists: ${exists ? "yes" : "no"}, repointed: ${repointed ? "yes" : "no"}`,
      ...(repointed
        ? [`  warning: root now leads to ${liveRealPath}; the grant covers only ${grant.realPath}`]
        : []),
    ]);
  }
  if (policy.grants.length === 0) {
    console.log("no permissions are granted");
  }
}

async function runPermissionsGrantCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: "string" },
      permission: { type: "string", multiple: true },
      note: { type: "string" },
      confirm: { type: "boolean", default: false },
      home: { type: "string" },
    },
    strict: true,
  });
  const { root, permission: requested, note } = values;
  if (root === undefined || requested === undefined || !values.confirm) {
    throw new UsageError(
      "permissions grant needs --root <dir>, at least one --permission <p> and --confirm",
    );
  }
  const permissions = requested.filter(isValidOperationPermission);
  if (permissions.length !== requested.length) {
    throw new UsageError(`--permission must be one of: ${ALL_OPERATION_PERMISSIONS.join(", ")}`);
  }
  if (note !== undefined && note.trim().length > MAX_GRANT_NOTE_LENGTH) {
    throw new UsageError(`--note must be at most ${MAX_GRANT_NOTE_LENGTH} characters`);
  }
  const store = openPermissions(createAppContext({ homeDir: values.home }));
  const { policyVersion, grant } = await store.grant({ rootPath: root, permissions, note });
  printLines([`granted ${grant.id}`, ...describeGrant(grant), `policyVersion: ${policyVersion}`]);
}

async function runPermissionsRevokeCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      confirm: { type: "boolean", default: false },
      home: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const [grantId, ...extra] = positionals;
  if (grantId === undefined || extra.length > 0 || !values.confirm) {
    throw new UsageError(
      "permissions revoke needs exactly one grant id and --confirm; see permissions list",
    );
  }
  const store = openPermissions(createAppContext({ homeDir: values.home }));
  const { policyVersion, removed } = await store.revoke(grantId);
  printLines([
    `revoked ${removed.id}`,
    ...describeGrant(removed),
    `policyVersion: ${policyVersion}`,
  ]);
}

async function runPermissionsCommand([action, ...argv]: string[]): Promise<void> {
  if (action === "list") {
    await runPermissionsListCommand(argv);
  } else if (action === "grant") {
    await runPermissionsGrantCommand(argv);
  } else if (action === "revoke") {
    await runPermissionsRevokeCommand(argv);
  } else {
    throw new UsageError("permissions needs one of: list, grant, revoke");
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
} else if (command === "scan") {
  await runScanCommand(rest);
} else if (command === "plan") {
  await runOperationCommand(() => runPlanCommand(rest));
} else if (command === "apply") {
  await runOperationCommand(() => runApplyCommand(rest));
} else if (command === "rollback") {
  await runOperationCommand(() => runRollbackCommand(rest));
} else if (command === "journal") {
  await runOperationCommand(() => runJournalCommand(rest));
} else if (command === "permissions") {
  await runOperationCommand(() => runPermissionsCommand(rest));
} else if (command === "help") {
  printHelp();
} else if (command === "version") {
  console.log(packageVersion());
} else {
  console.error(`unknown command: ${command} (planned for a later phase?)`);
  printHelp();
  process.exitCode = 1;
}
