import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { OperationJournal } from "../../src/core/operations/index.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type {
  CatalogAcceptCurrentResult,
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogImportResult,
  CatalogListResponse,
  CatalogSkillDetailDto,
  CatalogSkillDto,
  CatalogVerifyResult,
} from "../../src/shared/contracts/catalog.js";
import type { OperationPlan } from "../../src/shared/contracts/operations.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import { pendingRecord } from "../helpers/journal.js";
import { addSkill, makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
/** Every command is a process of its own. */
const SLOW = { timeout: 120_000 };

const homes: TmpHome[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

/** Runs the real command in its own process, from source: CI tests before it builds. */
async function cli(homeDir: string, ...args: string[]) {
  const argv = ["--import", "tsx", "src/cli/index.ts", ...args, "--home", homeDir];
  // Either of these could hide the very warnings that must not appear.
  const env = { ...process.env };
  delete env["NODE_OPTIONS"];
  delete env["NODE_NO_WARNINGS"];
  try {
    const output = await promisify(execFile)(process.execPath, argv, { cwd: repoRoot, env });
    return { code: 0, ...output };
  } catch (error) {
    const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
    return { code, stdout, stderr };
  }
}

/** A command that has to succeed without a word on stderr, such as a SQLite warning. */
async function run(homeDir: string, ...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await cli(homeDir, ...args);
  expect(stderr, args.join(" ")).toBe("");
  expect(code, args.join(" ")).toBe(0);
  return stdout;
}

/** The same with `--json`, whose output has to be nothing but JSON. */
async function runJson<T>(homeDir: string, ...args: string[]): Promise<T> {
  return JSON.parse(await run(homeDir, ...args, "--json")) as T;
}

async function newHome(): Promise<{ homeDir: string; skillDir: string }> {
  const home = await makeTmpHome();
  homes.push(home);
  return {
    homeDir: home.homeDir,
    skillDir: await addSkill(home.homeDir, ".agents/skills", "demo"),
  };
}

async function readSnapshot(homeDir: string): Promise<ScanSnapshot> {
  const file = path.join(createAppContext({ homeDir }).snapshotsDir, "current.json");
  return JSON.parse(await fs.readFile(file, "utf8")) as ScanSnapshot;
}

/** Scans and returns the id of the instance at a path. */
async function scanFor(homeDir: string, lexicalPath: string): Promise<string> {
  await run(homeDir, "scan");
  const { instances } = await readSnapshot(homeDir);
  const found = instances.find((entry) => entry.lexicalPath === lexicalPath);
  expect(found, `not scanned: ${lexicalPath}`).toBeDefined();
  return found!.id;
}

const exists = (entryPath: string): Promise<boolean> =>
  fs.lstat(entryPath).then(
    () => true,
    () => false,
  );

/** Runs `start` until its initial scan is done and returns what it said on stderr. */
async function startOnce(homeDir: string): Promise<string> {
  const env = { ...process.env };
  delete env["NODE_OPTIONS"];
  delete env["NODE_NO_WARNINGS"];
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "src/cli/index.ts", "start", "--no-open", "--home", homeDir],
    { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const output = { stdout: "", stderr: "" };
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString("utf8")));
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        output.stdout += chunk.toString("utf8");
        if (output.stdout.includes("initial scan done")) {
          resolve();
        }
      });
    }),
  ]);
  child.kill();
  await exited;
  expect(output.stdout, output.stderr).toContain("listening on");
  expect(output.stdout, output.stderr).toContain("initial scan done");
  return output.stderr;
}

describe("starting the server from the CLI", () => {
  it("warns about unfinished operations and about nothing else", SLOW, async () => {
    const [clean, interrupted, corrupted] = [await newHome(), await newHome(), await newHome()];
    const record = pendingRecord();
    const journal = new OperationJournal(createAppContext({ homeDir: interrupted.homeDir }));
    await journal.create(record);
    const { journalDir } = createAppContext({ homeDir: corrupted.homeDir });
    await fs.mkdir(path.join(journalDir, "records"), { recursive: true });
    await fs.writeFile(path.join(journalDir, "records", "op-1.json"), "{broken");

    // One after the other, since each takes the next free port.
    expect(await startOnce(clean.homeDir)).toBe("");
    expect((await startOnce(interrupted.homeDir)).trim()).toBe(
      "warning: 1 operation(s) are unfinished; " +
        "resolve them with: agent-skill-hub journal --recover --confirm",
    );
    // Starting is no decision to recover.
    expect(await journal.load(record.operationId)).toEqual(record);
    expect((await startOnce(corrupted.homeDir)).trim()).toBe(
      "warning: operations are suspended by 1 corrupted journal record(s); " +
        "inspect them with: agent-skill-hub journal",
    );
  });
});

describe("recovering from the CLI", () => {
  it("settles interrupted operations only with --confirm", SLOW, async () => {
    const { homeDir } = await newHome();
    const record = pendingRecord();
    const journal = new OperationJournal(createAppContext({ homeDir }));
    await journal.create(record);

    for (const args of [["--recover"], ["--recover", "--no-confirm"]]) {
      const refused = await cli(homeDir, "journal", ...args);
      expect(refused, args.join(" ")).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr, args.join(" ")).toContain("confirm");
      expect(refused.stderr.trim().split("\n"), args.join(" ")).toHaveLength(1);
      expect(await journal.load(record.operationId)).toEqual(record);
    }
    const recovered = await cli(homeDir, "journal", "--recover", "--confirm");
    expect(recovered.stdout).toContain(`recovered ${record.operationId}`);
    expect((await journal.load(record.operationId))?.state).not.toBe(record.state);

    const help = await run(homeDir, "--help");
    expect(help).toContain("Required with --recover and --quarantine");
    expect(help).toContain("catalog accept-current <installationId> --confirm");
    expect(help).toContain("catalog forget <installationId> --confirm");
  });
});

describe("catalog commands of the CLI", () => {
  it("imports, lists, shows, checks and retires with clean JSON", SLOW, async () => {
    const { homeDir, skillDir } = await newHome();
    const { catalogDbFile } = createAppContext({ homeDir });
    const instanceId = await scanFor(homeDir, skillDir);
    await run(
      homeDir,
      ...["permissions", "grant", "--root", path.dirname(skillDir)],
      ...["--permission", "read-content", "--confirm"],
    );
    const before = await runJson<CatalogHealthDto>(homeDir, "catalog", "status");
    expect(before).toMatchObject({ initialized: false, suspended: false });
    expect(await exists(catalogDbFile)).toBe(false);

    const imported = JSON.parse(
      await run(
        homeDir,
        ...["catalog", "import", instanceId, "--slug", "my-demo", "--name", "My demo"],
        ...["--note", "first", "--confirm", "--json"],
      ),
    ) as CatalogImportResult;
    const { skill, revision } = imported;
    expect(imported).toMatchObject({
      skill: { slug: "my-demo", displayName: "My demo" },
      revision: { note: "first", fileCount: 1 },
      warnings: [],
    });

    const list = await runJson<CatalogListResponse>(homeDir, "catalog", "list");
    expect(list.skills).toMatchObject([{ ...skill, headRevision: revision }]);
    const detail = await runJson<CatalogSkillDetailDto>(homeDir, "catalog", "show", skill.skillId);
    expect(detail).toMatchObject({ skill, revisions: [revision], installations: [] });
    const verified = await runJson<CatalogVerifyResult>(homeDir, "catalog", "verify");
    expect(verified.results).toEqual([]);
    const report = await runJson<CatalogFsckReportDto>(homeDir, "catalog", "fsck");
    expect(report).toMatchObject({ ok: true, checkedRevisions: 1, issues: [] });

    const unconfirmed = await cli(homeDir, "catalog", "retire", skill.skillId, "--json");
    expect(unconfirmed).toMatchObject({ code: 1, stdout: "" });
    expect(unconfirmed.stderr).toContain("--confirm");
    const kept = await runJson<CatalogSkillDetailDto>(homeDir, "catalog", "show", skill.skillId);
    expect(kept.skill.lifecycleState).toBe("active");
    const retired = await runJson<CatalogSkillDto>(
      homeDir,
      ...["catalog", "retire", skill.skillId, "--confirm"],
    );
    expect(retired).toMatchObject({ skillId: skill.skillId, lifecycleState: "retired" });

    // For people, the same commands describe what they found.
    const [status, listed, shown, checked] = await Promise.all([
      run(homeDir, "catalog", "status"),
      run(homeDir, "catalog", "list"),
      run(homeDir, "catalog", "show", skill.skillId),
      run(homeDir, "catalog", "fsck"),
    ]);
    expect(status).toContain("catalog: ready");
    expect(listed).toContain(`${skill.skillId}  my-demo (My demo)  retired`);
    expect(shown).toContain(revision.revisionId);
    expect(checked).toContain("ok");
  });

  it("changes nothing without --confirm or with unusable arguments", SLOW, async () => {
    const { homeDir, skillDir } = await newHome();
    const instanceId = await scanFor(homeDir, skillDir);
    const cases: [args: string[], message: string][] = [
      [["import", instanceId], "--confirm"],
      [["import", instanceId, "--json"], "--confirm"],
      [["import", "--confirm"], "exactly one instance id"],
      [["import", instanceId, "extra", "--confirm"], "exactly one instance id"],
      [["import", skillDir, "--confirm"], "unknown instance"],
      [["import", instanceId, "--path", skillDir, "--confirm"], "--path"],
      [["retire", "some-skill"], "--confirm"],
      [["retire", "some-skill", "--confirm"], "no such skill"],
      [["accept-current", "some-installation"], "--confirm"],
      [["accept-current", "--confirm"], "exactly one installation id"],
      [["accept-current", "a", "b", "--confirm"], "exactly one installation id"],
      [["accept-current", "some-installation", "--confirm"], "no such managed installation"],
      [["forget", "some-installation"], "--confirm"],
      [["forget", "some-installation", "--json"], "--confirm"],
      [["forget", "--confirm"], "exactly one installation id"],
      [["forget", "some-installation", "--confirm"], "no such managed installation"],
      [["forget", "some-installation", "--note", "x", "--confirm"], "--note"],
      [["show"], "exactly one skill id"],
      [["show", "some-skill", "--json"], "no such skill"],
      [["verify", "--installation", "a", "--installation", "b"], "no such managed installation"],
      [["export"], "status, list, show, import, verify, fsck, retire, accept-current, forget"],
    ];
    const results = await Promise.all(cases.map(([args]) => cli(homeDir, "catalog", ...args)));
    for (const [index, [args, message]] of cases.entries()) {
      const label = args.join(" ");
      expect(results[index], label).toMatchObject({ code: 1, stdout: "" });
      expect(results[index]!.stderr, label).toContain(message);
      // One line for the user, neither a stack trace nor a warning.
      expect(results[index]!.stderr.trim().split("\n"), label).toHaveLength(1);
    }
    expect(await exists(createAppContext({ homeDir }).catalogDbFile)).toBe(false);
    expect(await runJson(homeDir, "catalog", "status")).toMatchObject({ initialized: false });
  });

  it("deploys and updates through plan and apply, and reports drift", SLOW, async () => {
    const { homeDir, skillDir } = await newHome();
    const targetRoot = await makeDir(homeDir, ".claude/skills");
    const dir = path.join(targetRoot, "demo");
    const instanceId = await scanFor(homeDir, skillDir);
    await run(
      homeDir,
      ...["permissions", "grant", "--root", targetRoot, "--confirm"],
      ...["--permission", "install-managed", "--permission", "update-managed"],
    );
    const importing = ["catalog", "import", instanceId, "--confirm"];
    const first = await runJson<CatalogImportResult>(homeDir, ...importing);
    const { skillId } = first.skill;
    await fs.appendFile(path.join(skillDir, "SKILL.md"), "second version\n");
    const second = await runJson<CatalogImportResult>(homeDir, ...importing, "--skill", skillId);
    expect(second.skill.skillId).toBe(skillId);

    const planFile = path.join(homeDir, "plan.json");
    const commit = async (...args: string[]): Promise<string> => {
      const described = await run(homeDir, "plan", ...args, "--out", planFile);
      const plan = JSON.parse(await fs.readFile(planFile, "utf8")) as OperationPlan;
      expect(described).toContain(`revision ${plan.items[0]!.catalogRef!.revisionId} -> ${dir}`);
      expect(described).not.toContain("null");
      const applied = await run(
        homeDir,
        ...["apply", "--plan", planFile, "--digest", plan.planDigest, "--confirm"],
      );
      expect(applied).toContain("COMMITTED");
      return /operation (\S+):/.exec(applied)![1]!;
    };
    const deploy = ["--kind", "deploy-managed", "--skill", skillId, "--target-root", "home"];
    await commit(
      ...[...deploy, "--path", ".claude/skills/demo"],
      ...["--revision", first.revision.revisionId],
    );
    const { installations } = await runJson<CatalogSkillDetailDto>(
      homeDir,
      ...["catalog", "show", skillId],
    );
    expect(installations).toMatchObject([{ realPath: dir, driftState: "current" }]);
    const { installationId } = installations[0]!;

    // The scan asks the catalog, since there is no marker file to go by.
    await scanFor(homeDir, dir);
    const { instances } = await readSnapshot(homeDir);
    expect(instances.find((entry) => entry.lexicalPath === dir)?.ownership).toBe("hub-managed");

    const operationId = await commit(
      ...["--kind", "update-managed", "--installation", installationId],
      ...["--revision", second.revision.revisionId],
    );
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toContain("second version");
    expect(await run(homeDir, "rollback", operationId, "--confirm")).toContain("ROLLED_BACK");
    expect(await run(homeDir, "journal")).toContain("update-managed  ROLLED_BACK");
    const verify = ["catalog", "verify", "--installation", installationId];
    expect(await run(homeDir, ...verify)).toContain(`${installationId}  current`);

    await fs.appendFile(path.join(dir, "SKILL.md"), "edited here\n");
    const drifted = await cli(homeDir, ...verify, "--json");
    expect(drifted).toMatchObject({ code: 1, stderr: "" });
    expect(JSON.parse(drifted.stdout)).toMatchObject({
      results: [{ installationId, previousState: "current", driftState: "drifted" }],
    });

    await makeDir(dir, ".venv/bin");
    const accepting = ["catalog", "accept-current", installationId, "--note", "mine"];
    const accepted = await runJson<CatalogAcceptCurrentResult>(homeDir, ...accepting, "--confirm");
    expect(accepted).toMatchObject({
      installation: { installationId, driftState: "current" },
      revision: { note: "mine", parentRevisionIds: [first.revision.revisionId] },
      warnings: ["skipped-runtime-dirs:.venv"],
    });
    const described = await run(homeDir, ...verify);
    expect(described).toContain(`${installationId}  current`);
    expect(described).toContain("not compared: .venv");
    await fs.appendFile(path.join(dir, "SKILL.md"), "edited once more\n");
    const again = await run(homeDir, ...["catalog", "accept-current", installationId, "--confirm"]);
    expect(again).toContain(`accepted the content of ${dir}`);
    expect(again).toContain("warning: skipped-runtime-dirs:.venv");

    const forgotten = await run(homeDir, "catalog", "forget", installationId, "--confirm");
    expect(forgotten).toContain(`forgot ${installationId}  ${dir}`);
    expect(await fs.readFile(path.join(dir, "SKILL.md"), "utf8")).toContain("edited once more");
    expect(
      (await runJson<CatalogSkillDetailDto>(homeDir, "catalog", "show", skillId)).installations,
    ).toEqual([]);

    const unusable: [args: string[], message: string][] = [
      [deploy, "needs --skill, --revision, --target-root, --path"],
      [["--kind", "update-managed", "--revision", "a"], "needs --installation, --revision"],
      [["--kind", "archive", "--instance", "a", "--skill", "b"], "does not take --skill"],
      [["--kind", "restore"], "needs --restore-op"],
      [["--kind", "archive"], "needs --instance"],
    ];
    const results = await Promise.all(unusable.map(([args]) => cli(homeDir, "plan", ...args)));
    for (const [index, [args, message]] of unusable.entries()) {
      expect(results[index], args.join(" ")).toMatchObject({ code: 1, stdout: "" });
      expect(results[index]!.stderr, args.join(" ")).toContain(message);
    }
  });

  it("reports a damaged catalog with a failing exit code", SLOW, async () => {
    const { homeDir, skillDir } = await newHome();
    const instanceId = await scanFor(homeDir, skillDir);
    const { catalogDbFile } = createAppContext({ homeDir });
    await fs.writeFile(catalogDbFile, "this is not a database", "utf8");
    const [status, list, fsck, described, refused] = await Promise.all([
      cli(homeDir, "catalog", "status", "--json"),
      cli(homeDir, "catalog", "list", "--json"),
      cli(homeDir, "catalog", "fsck", "--json"),
      cli(homeDir, "catalog", "status"),
      cli(homeDir, "catalog", "import", instanceId, "--confirm"),
    ]);
    for (const result of [status, list, fsck]) {
      expect(result).toMatchObject({ code: 1, stderr: "" });
    }
    expect(JSON.parse(status.stdout)).toMatchObject({ suspended: true });
    expect(JSON.parse(list.stdout)).toMatchObject({ health: { suspended: true }, skills: [] });
    expect(JSON.parse(fsck.stdout)).toMatchObject({ ok: false });
    expect(described.stdout).toContain("catalog: suspended");
    expect(described.stderr).toContain("not a SQLite database");
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toContain("suspended");
    expect(await fs.readFile(catalogDbFile, "utf8")).toBe("this is not a database");
    // Scanning does not depend on the catalog.
    await run(homeDir, "scan");
  });

  it("escapes control characters from imported names", SLOW, async () => {
    const { homeDir, skillDir } = await newHome();
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      '---\nname: "a\\u202eb\\u001b[2K"\ndescription: test\n---\n',
      "utf8",
    );
    const note = "x\u202ey\u001b[2K";
    const instanceId = await scanFor(homeDir, skillDir);
    const importing = ["catalog", "import", instanceId, "--confirm", "--note", note];
    const outputs = [
      await run(homeDir, ...importing, "--json"),
      await run(homeDir, "catalog", "list"),
      await run(homeDir, "catalog", "list", "--json"),
    ];
    for (const output of outputs) {
      expect(output).not.toContain("\u001b");
      expect(output).not.toContain("\u202e");
    }
  });
});
