#!/usr/bin/env node
import "./suppress-sqlite-warning.js";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { FileLockTimeoutError, writeFileAtomic } from "../core/storage/atomic.js";
import {
  exportPlanJson,
  HOME_TARGET_ROOT_ID,
  isCatalogError,
  JournalError,
  listPendingStagingDirNames,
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
import { createHubManagedLookup, runScan } from "../core/scanner/scan.js";
import { SkillMdCache } from "../core/scanner/skill-md-cache.js";
import { SnapshotStore } from "../core/snapshots/store.js";
import { ApprovedRootStore } from "../core/storage/approved-roots.js";
import { ConfigStore } from "../core/storage/config-store.js";
import { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import { createAppContext, type AppContext } from "../core/storage/app-context.js";
import { ProjectsManager } from "../core/storage/projects.js";
import { findPackageRoot } from "../core/packaging/package-root.js";
import { loopbackOrigins } from "../server/security/local-only.js";
import { BOOTSTRAP_FRAGMENT_PARAM } from "../server/security/sessions.js";
import type {
  CatalogHealthDto,
  CatalogRevisionDto,
  CatalogSkillDto,
} from "../shared/contracts/catalog.js";
import type {
  OperationExecutionResult,
  OperationItemPlan,
  OperationKind,
  OperationPlan,
} from "../shared/contracts/operations.js";
// Escape codes or line breaks in untrusted text, such as names of scanned
// directories, could otherwise forge what the user reads before confirming.
import { escapeUnsafeText as safeTerminalText } from "../shared/safe-text.js";
import { findAvailablePort } from "./find-port.js";
import { openBrowser } from "./open-browser.js";

// `core/catalog/service.js` and `server/app.js` load `node:sqlite`. Node does that
// for every static import before it runs the first line of any module, so also
// before the warning is suppressed above. Both MUST be imported dynamically, and
// nothing that is imported statically here may import them.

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
  agent-skill-hub catalog status [options]
  agent-skill-hub catalog list [options]
  agent-skill-hub catalog show <skillId> [options]
  agent-skill-hub catalog import <instanceId> --confirm [options]
  agent-skill-hub catalog verify [options]
  agent-skill-hub catalog fsck [options]
  agent-skill-hub catalog retire <skillId> --confirm [options]
  agent-skill-hub catalog accept-current <installationId> --confirm [options]
  agent-skill-hub catalog forget <installationId> --confirm [options]

start options:
  --port <number>   Preferred port (default ${DEFAULT_PORT}; next free port on conflict)
  --no-open         Do not open the browser automatically
  --watch           Debounce file changes in scanned roots into automatic rescans
  --home <dir>      Override the home directory (testing/demos)

scan options:
  --home <dir>      Override the home directory (testing/demos)

plan options (a dry run: nothing is changed):
  --kind <kind>     archive, unlink-symlink, remove-broken-symlink, restore,
                    deploy-managed or update-managed
  --instance <id>   Target from the latest scan; repeat for several
  --restore-op <id> Journaled operation to restore (with --kind restore)
  --skill <id>      Catalog skill to install (with --kind deploy-managed)
  --revision <id>   Its revision to install (with both managed kinds)
  --target-root <r> "${HOME_TARGET_ROOT_ID}", or the id of a project, an approved root or a scanned
                    root (with --kind deploy-managed)
  --path <rel>      Directory to create below that root, such as
                    .claude/skills/my-skill (with --kind deploy-managed)
  --platform <id>   Platform it is meant for (optional, with --kind deploy-managed)
  --installation <id>  Managed installation to replace (with --kind update-managed)
  --marker          Also write .hub-managed.json into the copy (both managed kinds);
                    an update keeps an existing marker unless --no-marker is given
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
  --confirm         Required with --recover and --quarantine; without it nothing is changed
  --home <dir>      Override the home directory (testing/demos)

permissions options (what plan, apply and rollback may do, and where):
  --root <dir>      Absolute directory to grant on; one grant per directory
  --permission <p>  Permission to grant; repeat for several:
                    ${ALL_OPERATION_PERMISSIONS.slice(0, 4).join(", ")},
                    ${ALL_OPERATION_PERMISSIONS.slice(4).join(", ")}
  --note <text>     Reminder stored with the grant (at most ${MAX_GRANT_NOTE_LENGTH} characters)
  --confirm         Required to grant or revoke; without it nothing is changed
  --home <dir>      Override the home directory (testing/demos)

catalog options (the catalog keeps immutable copies of skills in the Hub's own directory):
  --skill <id>      import: add a revision to this skill instead of a new skill
  --slug <s>        import: short name of the new skill
  --name <display>  import: display name of the new skill
  --note <text>     import, accept-current: reminder stored with the revision
  --installation <id>  verify: check only this installation; repeat for several
  --confirm         Required to import, retire, accept-current or forget; without it
                    nothing is changed. Importing from outside the home directory
                    needs read-content, and accept-current needs update-managed
  --json            Print the result as JSON and nothing else
  --home <dir>      Override the home directory (testing/demos)

  accept-current keeps local edits: the present content of a managed installation
  becomes a new revision and the one that is installed there. forget stops managing
  an installation. Neither changes the content of the directory.

  status and list exit with 1 when the catalog is suspended, fsck when it finds an
  error, and verify when an installation is not what the catalog recorded.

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
  const { context, projects, approvedRoots, snapshots, catalog, journal } = await openServices(
    values.home,
  );
  const customStore = new CustomPlatformStore(context.customPlatformsFile);
  const registry = new PlatformRegistry(
    loadBuiltinPlatforms(),
    (await customStore.load()).platforms,
  );
  const cache = await SkillMdCache.load(context.skillMdCacheFile);

  const snapshot = await runScan({
    context,
    platformDefs: registry.listAll(),
    projects: projects.list(),
    approvedRoots: approvedRoots.list(),
    cache,
    lookupHubManagedVerified: createHubManagedLookup(catalog, context.os),
    ignoredDirNames: await listPendingStagingDirNames(journal),
  });
  await snapshots.save(snapshot);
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

/**
 * Says at startup what an interrupted operation left behind, which is otherwise
 * only seen by those who look at the journal. Changes nothing: recovery moves
 * files, so it is left to an explicit command.
 */
async function warnAboutJournal(context: AppContext): Promise<void> {
  try {
    const { suspended, corruptedFiles, pendingOperations } = await new OperationJournal(
      context,
    ).inspectHealth();
    if (suspended) {
      console.warn(
        `warning: operations are suspended by ${corruptedFiles.length} corrupted journal ` +
          "record(s); inspect them with: agent-skill-hub journal",
      );
    }
    if (pendingOperations.length > 0) {
      console.warn(
        `warning: ${pendingOperations.length} operation(s) are unfinished; ` +
          "resolve them with: agent-skill-hub journal --recover --confirm",
      );
    }
  } catch (error) {
    // The journal is no reason not to start: browsing works without it.
    console.warn(
      safeTerminalText(
        `warning: the operation journal could not be read: ${(error as Error).message}`,
      ),
    );
  }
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

  const { buildServer, listenLocalOnly, LOOPBACK_HOST } = await import("../server/app.js");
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
  await warnAboutJournal(context);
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

/** The services the HTTP API uses, over the same files. */
async function openServices(homeDir: string | undefined) {
  const context = createAppContext({ homeDir });
  const configStore = new ConfigStore(context.configFile);
  const projects = new ProjectsManager(configStore, (await configStore.load()).config, context.os);
  const approvedRoots = new ApprovedRootStore(
    context.approvedRootsFile,
    context.homeDir,
    context.os,
  );
  await approvedRoots.load();
  const snapshots = new SnapshotStore(context.snapshotsDir);
  const shared = {
    context,
    permissions: openPermissions(context),
    projects,
    approvedRoots,
    getSnapshot: () => snapshots.loadCurrent(),
  };
  const { CatalogService } = await import("../core/catalog/service.js");
  const catalog = new CatalogService(shared);
  const journal = new OperationJournal(context);
  const operations = new OperationService({ ...shared, journal, catalog });
  return { context, projects, approvedRoots, snapshots, catalog, journal, operations };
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
      isCatalogError(error) ||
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

function describePlanItem(item: OperationItemPlan): string {
  const { kind, target, backupPath, destinationPath, catalogRef } = item;
  if (kind === "restore") {
    return `${backupPath} -> ${destinationPath}`;
  }
  const backup = backupPath === null ? "" : ` (backup: ${backupPath})`;
  return catalogRef === undefined
    ? `${target.lexicalPath}${backup}`
    : `revision ${catalogRef.revisionId} -> ${target.lexicalPath}${backup}`;
}

function describePlan(plan: OperationPlan): string {
  return [
    `plan ${plan.planId}: ${plan.kind}, ${plan.riskLevel} risk`,
    ...plan.items.map((item) => `  ${describePlanItem(item)}`),
    ...plan.warnings.map((warning) => `warning: ${warning}`),
    ...plan.blockers.map((blocker) => `blocked: ${blocker}`),
    `expires: ${plan.expiresAt}`,
    `digest: ${plan.planDigest}`,
  ]
    .map(safeTerminalText)
    .join("\n");
}

/**
 * JSON for standard output, which leaves DEL, C1 and bidirectional characters as
 * they are. They only occur inside strings, where the escape means the same, so
 * the content, such as a plan and its digest, stays valid.
 */
function printableJson(json: string): string {
  return json.split("\n").map(safeTerminalText).join("\n");
}

interface PlanOptions {
  needs: readonly string[];
  takes: readonly string[];
}

const ON_INSTANCES: PlanOptions = { needs: ["instance"], takes: [] };

/** The options that say what a plan is about; every other one is refused. */
const PLAN_OPTIONS: Record<OperationKind, PlanOptions> = {
  archive: ON_INSTANCES,
  "unlink-symlink": ON_INSTANCES,
  "remove-broken-symlink": ON_INSTANCES,
  restore: { needs: ["restore-op"], takes: [] },
  "deploy-managed": {
    needs: ["skill", "revision", "target-root", "path"],
    takes: ["platform", "marker"],
  },
  "update-managed": { needs: ["installation", "revision"], takes: ["marker"] },
};

function flags(names: readonly string[]): string {
  return names.map((name) => `--${name}`).join(", ");
}

async function runPlanCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      kind: { type: "string" },
      instance: { type: "string", multiple: true },
      "restore-op": { type: "string" },
      skill: { type: "string" },
      revision: { type: "string" },
      "target-root": { type: "string" },
      path: { type: "string" },
      platform: { type: "string" },
      installation: { type: "string" },
      marker: { type: "boolean" },
      out: { type: "string" },
      home: { type: "string" },
    },
    allowNegative: true,
    strict: true,
  });
  const kind = operationKindSchema.safeParse(values.kind);
  if (!kind.success) {
    throw new UsageError(`--kind must be one of: ${operationKindSchema.options.join(", ")}`);
  }
  const { needs, takes } = PLAN_OPTIONS[kind.data];
  const given = Object.keys(values).filter((name) => !["kind", "out", "home"].includes(name));
  if (needs.some((name) => !given.includes(name))) {
    throw new UsageError(`--kind ${kind.data} needs ${flags(needs)}`);
  }
  const unexpected = given.filter((name) => !needs.includes(name) && !takes.includes(name));
  if (unexpected.length > 0) {
    throw new UsageError(`--kind ${kind.data} does not take ${flags(unexpected)}`);
  }

  const { operations } = await openServices(values.home);
  const plan = await operations.plan({
    kind: kind.data,
    selectedInstanceIds: values.instance,
    restoreOperationId: values["restore-op"],
    skillId: values.skill,
    revisionId: values.revision,
    targetRootId: values["target-root"],
    relativePath: values.path,
    platformId: values.platform,
    installationId: values.installation,
    writeMarker: values.marker,
  });
  if (values.out === undefined) {
    // Keeps standard output pure JSON, so it can be redirected to a file.
    process.stdout.write(printableJson(exportPlanJson(plan)));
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
  const { operations } = await openServices(values.home);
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
  const { operations } = await openServices(values.home);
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
  if (values.recover && !values.confirm) {
    throw new UsageError(
      "--recover settles interrupted operations, which can move files back to where they were; " +
        "add --confirm to do it",
    );
  }
  const { operations } = await openServices(values.home);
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

/** Every catalog command takes these. */
const CATALOG_OPTIONS = {
  json: { type: "boolean", default: false },
  home: { type: "string" },
} as const;

/** With --json the result alone, so that it can be piped; otherwise its description. */
function printResult(json: boolean, result: object, describe: () => string[]): void {
  if (json) {
    console.log(printableJson(JSON.stringify(result, null, 2)));
  } else {
    printLines(describe());
  }
}

function reportSuspension({ suspended, suspendReason }: CatalogHealthDto, json: boolean): void {
  if (!suspended) {
    return;
  }
  process.exitCode = 1;
  if (!json) {
    console.error(
      safeTerminalText(`the skill catalog is suspended: ${suspendReason ?? "unknown"}`),
    );
    console.error("nothing can be changed in it; inspect it with: catalog fsck");
  }
}

function describeSkill({ skillId, slug, displayName, lifecycleState }: CatalogSkillDto): string {
  const label = displayName === slug ? slug : `${slug} (${displayName})`;
  return `${skillId}  ${label}${lifecycleState === "active" ? "" : `  ${lifecycleState}`}`;
}

function describeRevision(revision: CatalogRevisionDto): string {
  const { revisionId, createdAt, treeDigest, fileCount, totalBytes, note } = revision;
  return (
    `${revisionId}  ${createdAt}  tree ${treeDigest.slice(0, 12)}, ` +
    `${fileCount} files, ${totalBytes} bytes${note === null ? "" : `  ${note}`}`
  );
}

async function runCatalogStatusCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: CATALOG_OPTIONS, strict: true });
  const { catalog } = await openServices(values.home);
  const health = await catalog.getHealth();
  printResult(values.json, health, () => [
    `catalog: ${health.suspended ? "suspended" : health.initialized ? "ready" : "not created yet"}`,
    ...(health.schemaVersion === null ? [] : [`schema version: ${health.schemaVersion}`]),
    `skills: ${health.skillCount}, revisions: ${health.revisionCount}, ` +
      `installations: ${health.installationCount}`,
    `objects: ${health.objectCount}, ${health.totalObjectBytes} bytes`,
  ]);
  reportSuspension(health, values.json);
}

async function runCatalogListCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: CATALOG_OPTIONS, strict: true });
  const { catalog } = await openServices(values.home);
  const list = await catalog.listSkills();
  printResult(values.json, list, () => {
    if (list.skills.length === 0) {
      return ["no skills are in the catalog"];
    }
    return list.skills.flatMap((skill) => {
      const drift = Object.entries(skill.driftCounts)
        .filter(([, count]) => count > 0)
        .map(([state, count]) => `${count} ${state}`);
      return [
        describeSkill(skill),
        ...(skill.headRevision === null ? [] : [`  head: ${describeRevision(skill.headRevision)}`]),
        `  revisions: ${skill.revisionCount}, installations: ${skill.installationCount}` +
          (drift.length === 0 ? "" : ` (${drift.join(", ")})`),
      ];
    });
  });
  reportSuspension(list.health, values.json);
}

async function runCatalogShowCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: CATALOG_OPTIONS,
    allowPositionals: true,
    strict: true,
  });
  const [skillId, ...extra] = positionals;
  if (skillId === undefined || extra.length > 0) {
    throw new UsageError("catalog show needs exactly one skill id; see catalog list");
  }
  const { catalog } = await openServices(values.home);
  const detail = await catalog.getSkillDetail(skillId);
  printResult(values.json, detail, () => [
    describeSkill(detail.skill),
    "revisions:",
    ...detail.revisions.map(
      (revision) =>
        `  ${describeRevision(revision)}` +
        (revision.revisionId === detail.skill.headRevisionId ? "  (head)" : ""),
    ),
    ...(detail.installations.length === 0 ? [] : ["installations:"]),
    ...detail.installations.flatMap((installation) => [
      `  ${installation.installationId}  ${installation.driftState}  ${installation.lexicalPath}`,
      `    revision: ${installation.installedRevisionId}`,
    ]),
    ...(detail.sources.length === 0 ? [] : ["sources:"]),
    ...detail.sources.map(
      ({ kind, localOrigin, upstreamRef }) =>
        `  ${kind}  ${localOrigin ?? upstreamRef ?? "unknown origin"}`,
    ),
  ]);
}

async function runCatalogImportCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...CATALOG_OPTIONS,
      skill: { type: "string" },
      slug: { type: "string" },
      name: { type: "string" },
      note: { type: "string" },
      confirm: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const [instanceId, ...extra] = positionals;
  if (instanceId === undefined || extra.length > 0 || !values.confirm) {
    throw new UsageError(
      "catalog import needs exactly one instance id from the latest scan and --confirm",
    );
  }
  const { catalog } = await openServices(values.home);
  const imported = await catalog.importFromInstance({
    instanceId,
    skillId: values.skill,
    slug: values.slug,
    displayName: values.name,
    note: values.note,
    confirm: values.confirm,
  });
  printResult(values.json, imported, () => [
    `imported ${describeSkill(imported.skill)}`,
    `  revision: ${describeRevision(imported.revision)}`,
    `  objects: ${imported.storedObjectCount} stored, ${imported.reusedObjectCount} reused`,
    ...imported.warnings.map((warning) => `warning: ${warning}`),
  ]);
}

async function runCatalogVerifyCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { ...CATALOG_OPTIONS, installation: { type: "string", multiple: true } },
    strict: true,
  });
  const { catalog } = await openServices(values.home);
  const verified = await catalog.verifyInstallations({ installationIds: values.installation });
  printResult(values.json, verified, () =>
    verified.results.length === 0
      ? ["no installations are managed by the catalog"]
      : verified.results.flatMap(
          ({ installationId, driftState, lexicalPath, reasons, runtimeDirsPresent = [] }) => [
            `${installationId}  ${driftState}  ${lexicalPath}`,
            ...reasons.map((reason) => `  ${reason}`),
            ...(runtimeDirsPresent.length === 0
              ? []
              : [`  not compared: ${runtimeDirsPresent.join(", ")}`]),
          ],
        ),
  );
  if (verified.results.some(({ driftState }) => driftState !== "current")) {
    process.exitCode = 1;
  }
}

async function runCatalogFsckCommand(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: CATALOG_OPTIONS, strict: true });
  const { catalog } = await openServices(values.home);
  const report = await catalog.runFsck();
  printResult(values.json, report, () => [
    `checked ${report.checkedRevisions} revisions, ${report.checkedManifests} manifests and ` +
      `${report.checkedObjects} objects: ${report.ok ? "ok" : "errors found"}`,
    ...report.issues.map(
      ({ severity, code, subject, message }) => `${severity} ${code} ${subject}: ${message}`,
    ),
  ]);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

async function runCatalogRetireCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...CATALOG_OPTIONS, confirm: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const [skillId, ...extra] = positionals;
  if (skillId === undefined || extra.length > 0 || !values.confirm) {
    throw new UsageError("catalog retire needs exactly one skill id and --confirm");
  }
  const { catalog } = await openServices(values.home);
  const skill = await catalog.retireSkill({ skillId, confirm: values.confirm });
  printResult(values.json, skill, () => [
    describeSkill(skill),
    "it accepts no new revisions; what is stored and installed stays as it is",
  ]);
}

async function runCatalogAcceptCurrentCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      ...CATALOG_OPTIONS,
      note: { type: "string" },
      confirm: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
  });
  const [installationId, ...extra] = positionals;
  if (installationId === undefined || extra.length > 0 || !values.confirm) {
    throw new UsageError(
      "catalog accept-current needs exactly one installation id and --confirm; see catalog show",
    );
  }
  const { catalog } = await openServices(values.home);
  const accepted = await catalog.acceptCurrentContent({
    installationId,
    ...(values.note === undefined ? {} : { note: values.note }),
    confirm: values.confirm,
  });
  printResult(values.json, accepted, () => [
    `accepted the content of ${accepted.installation.lexicalPath}`,
    `  revision: ${describeRevision(accepted.revision)}`,
    `  objects: ${accepted.storedObjectCount} stored, ${accepted.reusedObjectCount} reused`,
    ...accepted.warnings.map((warning) => `warning: ${warning}`),
  ]);
}

async function runCatalogForgetCommand(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...CATALOG_OPTIONS, confirm: { type: "boolean", default: false } },
    allowPositionals: true,
    strict: true,
  });
  const [installationId, ...extra] = positionals;
  if (installationId === undefined || extra.length > 0 || !values.confirm) {
    throw new UsageError(
      "catalog forget needs exactly one installation id and --confirm; see catalog show",
    );
  }
  const { catalog } = await openServices(values.home);
  const forgotten = await catalog.forgetInstallation({ installationId, confirm: values.confirm });
  printResult(values.json, forgotten, () => [
    `forgot ${forgotten.installationId}  ${forgotten.lexicalPath}`,
    "it is no longer managed; its files stay as they are",
  ]);
}

const CATALOG_COMMANDS: ReadonlyMap<string | undefined, (argv: string[]) => Promise<void>> =
  new Map([
    ["status", runCatalogStatusCommand],
    ["list", runCatalogListCommand],
    ["show", runCatalogShowCommand],
    ["import", runCatalogImportCommand],
    ["verify", runCatalogVerifyCommand],
    ["fsck", runCatalogFsckCommand],
    ["retire", runCatalogRetireCommand],
    ["accept-current", runCatalogAcceptCurrentCommand],
    ["forget", runCatalogForgetCommand],
  ]);

async function runCatalogCommand([action, ...argv]: string[]): Promise<void> {
  const run = CATALOG_COMMANDS.get(action);
  if (run === undefined) {
    throw new UsageError(`catalog needs one of: ${[...CATALOG_COMMANDS.keys()].join(", ")}`);
  }
  await run(argv);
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
} else if (command === "catalog") {
  await runOperationCommand(() => runCatalogCommand(rest));
} else if (command === "help") {
  printHelp();
} else if (command === "version") {
  console.log(packageVersion());
} else {
  console.error(`unknown command: ${command} (planned for a later phase?)`);
  printHelp();
  process.exitCode = 1;
}
