import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogDbError,
  CatalogSuspendedError,
  openCatalogDatabase,
  withCatalogLock,
  type CatalogDatabase,
  type OpenCatalogDatabaseOptions,
} from "../../src/core/catalog/db.js";
import {
  CATALOG_LOCAL_ONLY_COLUMNS,
  CATALOG_LOCAL_TABLES,
  CATALOG_MIGRATIONS,
  CATALOG_PORTABLE_TABLES,
  type CatalogMigration,
} from "../../src/core/catalog/schema.js";
import { CatalogStore } from "../../src/core/catalog/store.js";
import { createAppContext, type AppContext } from "../../src/core/storage/app-context.js";
import { FileLockTimeoutError } from "../../src/core/storage/atomic.js";
import { CATALOG_SCHEMA_VERSION } from "../../src/shared/contracts/catalog.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const IS_POSIX = process.platform !== "win32";
const NOW = "2026-12-30T00:00:00.000Z";
const TREE = "a".repeat(64);
const execFileAsync = promisify(execFile);

/** The release after this one. */
const NEXT_VERSION = CATALOG_SCHEMA_VERSION + 1;
const NEXT: CatalogMigration = {
  version: NEXT_VERSION,
  description: "add a test table",
  up: (db) => db.exec("CREATE TABLE added_next (id TEXT PRIMARY KEY) STRICT"),
};
const WITH_NEXT = [...CATALOG_MIGRATIONS, NEXT];
/** What a catalog created by this release has recorded: one step per version. */
const CREATED = ["catalog_initialized", "catalog_migrated"];

let home: TmpHome;
let context: AppContext;
const opened: CatalogDatabase[] = [];

beforeEach(async () => {
  home = await makeTmpHome();
  context = createAppContext({ homeDir: home.homeDir });
});

afterEach(async () => {
  // Windows cannot delete a database that is still open.
  for (const db of opened.splice(0)) {
    db.close();
  }
  await home.cleanup();
});

async function open(opts: Partial<OpenCatalogDatabaseOptions> = {}): Promise<CatalogDatabase> {
  const db = await openCatalogDatabase({
    dbFile: context.catalogDbFile,
    backupsDir: context.catalogBackupsDir,
    ...opts,
  });
  opened.push(db);
  return db;
}

const openMemory = () => open({ dbFile: ":memory:" });

/** Creates a healthy catalog file and closes it again. */
async function createCatalog(opts: Partial<OpenCatalogDatabaseOptions> = {}): Promise<void> {
  (await open(opts)).close();
}

/** Changes the closed file behind the back of the code under test. */
function tamper(sql: string): void {
  const native = new DatabaseSync(context.catalogDbFile);
  native.exec(sql);
  native.close();
}

function addSkill(db: CatalogDatabase, skillId = "skill-1"): void {
  db.run(
    `INSERT INTO skills (skill_id, slug, display_name, lifecycle_state, created_at, updated_at)
     VALUES (?, 'demo', 'Demo', 'active', ?, ?)`,
    skillId,
    NOW,
    NOW,
  );
}

function addRevision(
  db: CatalogDatabase,
  row: Partial<Record<string, string | number | null>> = {},
  verb = "INSERT",
): void {
  const values = {
    revision_id: "rev-1",
    skill_id: "skill-1",
    parent_revision_ids: "[]",
    tree_digest: TREE,
    manifest_format: 1,
    skill_md_hash: "b".repeat(64),
    file_count: 1,
    total_bytes: 10,
    entry_name: "demo",
    has_scripts: 0,
    has_hooks: 0,
    has_mcp_config: 0,
    source_id: null,
    note: null,
    created_at: NOW,
    ...row,
  };
  const columns = Object.keys(values);
  db.run(
    `${verb} INTO skill_revisions (${columns.join(", ")})
     VALUES (${columns.map(() => "?").join(", ")})`,
    ...(Object.values(values) as (string | number | null)[]),
  );
}

function addInstallation(
  db: CatalogDatabase,
  row: Partial<Record<string, string | null>> = {},
): void {
  const values = {
    installation_id: "inst-1",
    skill_id: "skill-1",
    installed_revision_id: "rev-1",
    installed_tree_digest: TREE,
    lexical_path: "/skills/demo",
    real_path: "/skills/demo",
    scope: "global",
    deploy_mode: "copy",
    drift_state: "current",
    created_at: NOW,
    updated_at: NOW,
    ...row,
  };
  const columns = Object.keys(values);
  db.run(
    `INSERT INTO managed_installations (${columns.join(", ")})
     VALUES (${columns.map(() => "?").join(", ")})`,
    ...(Object.values(values) as (string | null)[]),
  );
}

function eventTypes(db: CatalogDatabase): string[] {
  return db
    .all<{ type: string }>("SELECT event_type AS type FROM catalog_events ORDER BY event_id")
    .map(({ type }) => type);
}

const constraint = (message: RegExp) =>
  expect.objectContaining({
    name: "CatalogDbError",
    code: "constraint",
    message: expect.stringMatching(message),
  });

describe("catalog schema", () => {
  it("seeds a new catalog and reports it as healthy", async () => {
    const db = await openMemory();
    expect(CATALOG_MIGRATIONS.at(-1)?.version).toBe(CATALOG_SCHEMA_VERSION);
    expect(db.getMeta("catalog_format_version")).toBe("1");
    expect(db.getMeta("suspended")).toBe("false");
    expect(db.getMeta("suspend_reason")).toBe("");
    expect(db.getMeta("no-such-key")).toBeNull();
    expect(eventTypes(db)).toEqual(CREATED);
    expect(db.getHealth()).toEqual({
      initialized: true,
      suspended: false,
      suspendReason: null,
      schemaVersion: CATALOG_SCHEMA_VERSION,
      deviceId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      skillCount: 0,
      revisionCount: 0,
      installationCount: 0,
      objectCount: 0,
      totalObjectBytes: 0,
    });
  });

  it("classifies every table and keeps portable tables free of local references", async () => {
    const db = await openMemory();
    const tables = db
      .all<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .map(({ name }) => name);
    expect(tables.sort()).toEqual([...CATALOG_PORTABLE_TABLES, ...CATALOG_LOCAL_TABLES].sort());

    for (const table of CATALOG_PORTABLE_TABLES) {
      const columns = db
        .all<{ name: string }>(`PRAGMA table_info(${table})`)
        .map(({ name }) => name);
      // Anything that looks like a local path must be declared as local-only.
      expect(
        columns.filter((name) => /path|local/.test(name)),
        table,
      ).toEqual(CATALOG_LOCAL_ONLY_COLUMNS[table] ?? []);
      for (const { table: target } of db.all<{ table: string }>(
        `PRAGMA foreign_key_list(${table})`,
      )) {
        expect(CATALOG_PORTABLE_TABLES, table).toContain(target);
      }
    }
  });

  it("creates the indexes the catalog queries rely on", async () => {
    const db = await openMemory();
    const names = db
      .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'index' AND sql NOTNULL")
      .map(({ name }) => name);
    expect(names.sort()).toEqual([
      "idx_installations_skill",
      "idx_revisions_digest",
      "idx_revisions_skill",
      "idx_skills_slug",
    ]);
  });

  it("blocks every way of changing or removing a revision", async () => {
    const db = await openMemory();
    addSkill(db);
    addRevision(db);
    const immutable = constraint(/skill_revisions is immutable/);
    expect(() => db.run("UPDATE skill_revisions SET note = 'edited'")).toThrow(immutable);
    expect(() => db.run("DELETE FROM skill_revisions")).toThrow(immutable);
    // REPLACE deletes the conflicting row, by primary key or by UNIQUE.
    expect(() => addRevision(db, { note: "replaced" }, "INSERT OR REPLACE")).toThrow(immutable);
    expect(() => addRevision(db, { revision_id: "rev-2" }, "INSERT OR REPLACE")).toThrow(immutable);
    expect(db.all("SELECT revision_id, note FROM skill_revisions")).toEqual([
      { revision_id: "rev-1", note: null },
    ]);
  });

  it("enforces foreign keys", async () => {
    const db = await openMemory();
    const foreignKey = constraint(/FOREIGN KEY/);
    expect(() => addRevision(db)).toThrow(foreignKey);
    addSkill(db);
    expect(() => addRevision(db, { source_id: "no-such-source" })).toThrow(foreignKey);
    addRevision(db);
    expect(() => addInstallation(db, { installed_revision_id: "nope" })).toThrow(foreignKey);
    addInstallation(db);
    expect(() => db.run("DELETE FROM skills")).toThrow(foreignKey);
  });

  it("enforces unique, check and type constraints", async () => {
    const db = await openMemory();
    addSkill(db);
    addRevision(db);
    addInstallation(db);
    expect(() => addRevision(db, { revision_id: "rev-2" })).toThrow(constraint(/UNIQUE/));
    // The same content may return later in the history, below another parent.
    addRevision(db, { revision_id: "rev-2", parent_revision_ids: '["rev-1"]' });
    expect(() => addInstallation(db, { installation_id: "inst-2" })).toThrow(constraint(/UNIQUE/));

    const rejectedRevisions = [
      { manifest_format: 2 },
      { file_count: -1 },
      { total_bytes: -1 },
      { total_bytes: "many" },
      { has_scripts: 2 },
      { revision_id: null },
    ];
    for (const row of rejectedRevisions) {
      expect(
        () => addRevision(db, { revision_id: "rev-3", tree_digest: "c", ...row }),
        JSON.stringify(row),
      ).toThrow(constraint(/./));
    }
    for (const row of [{ scope: "team" }, { deploy_mode: "symlink" }, { drift_state: "odd" }]) {
      expect(
        () => addInstallation(db, { installation_id: "inst-3", real_path: "/x", ...row }),
        JSON.stringify(row),
      ).toThrow(constraint(/CHECK/));
    }
    expect(() => db.run("UPDATE skills SET lifecycle_state = 'gone'")).toThrow(constraint(/CHECK/));
    const addSource = (kind: string, trust: string) =>
      db.run(
        "INSERT INTO sources (source_id, kind, trust_state, created_at) VALUES (?, ?, ?, ?)",
        kind,
        kind,
        trust,
        NOW,
      );
    addSource("external-repository", "quarantined");
    expect(() => addSource("torrent", "reviewed")).toThrow(constraint(/CHECK/));
    expect(() => addSource("unknown", "trusted")).toThrow(constraint(/CHECK/));
    expect(() =>
      db.run("INSERT INTO object_refs VALUES (?, ?, ?)", "d".repeat(64), -1, NOW),
    ).toThrow(constraint(/CHECK/));
  });
});

describe("transactions", () => {
  it("commits a result, and rolls everything back when the callback throws", async () => {
    const db = await openMemory();
    expect(
      db.transaction(() => {
        db.setMeta("kept", "yes");
        return 42;
      }),
    ).toBe(42);
    expect(() =>
      db.transaction(() => {
        db.setMeta("kept", "no");
        throw new Error("work failed");
      }),
    ).toThrow("work failed");
    expect(db.getMeta("kept")).toBe("yes");
    // The failure left no transaction open.
    db.transaction(() => db.setMeta("kept", "again"));
    expect(db.getMeta("kept")).toBe("again");
  });

  it("refuses nested and asynchronous transactions", async () => {
    const db = await openMemory();
    expect(() => db.transaction(() => db.transaction(() => 1))).toThrow(
      expect.objectContaining({ code: "nested-transaction" }),
    );
    expect(() =>
      db.transaction(async () => {
        db.setMeta("async", "yes");
      }),
    ).toThrow(expect.objectContaining({ code: "async-transaction" }));
    expect(db.getMeta("async")).toBeNull();
  });

  it("refuses everything once closed", async () => {
    const db = await openMemory();
    const statement = db.prepare("SELECT 1");
    expect(db.isOpen).toBe(true);
    db.close();
    db.close();
    expect(db.isOpen).toBe(false);
    const closed = expect.objectContaining({ code: "closed" });
    expect(() => statement.get()).toThrow(closed);
    expect(() => db.setMeta("a", "b")).toThrow(closed);
    expect(() => db.getHealth()).toThrow(closed);
  });
});

describe("opening a catalog file", () => {
  it("applies the durability pragmas and persists across reopening", async () => {
    const db = await open();
    const pragma = (name: string) => Object.values(db.get(`PRAGMA ${name}`) ?? {})[0];
    expect(pragma("journal_mode")).toBe("wal");
    expect(pragma("synchronous")).toBe(2);
    expect(pragma("foreign_keys")).toBe(1);
    expect(pragma("busy_timeout")).toBe(5000);
    const deviceId = db.getMeta("device_id");
    addSkill(db);
    db.close();

    const reopened = await open();
    expect(reopened.getHealth()).toMatchObject({
      deviceId,
      skillCount: 1,
      schemaVersion: CATALOG_SCHEMA_VERSION,
    });
    expect(eventTypes(reopened)).toEqual(CREATED);
  });

  it.skipIf(!IS_POSIX)("keeps the database and its sidecars private", async () => {
    const modes = async () => {
      const found: Record<string, number> = {};
      for (const name of await fs.readdir(context.configDir)) {
        if (name.startsWith("catalog.db")) {
          found[name] = (await fs.stat(path.join(context.configDir, name))).mode & 0o777;
        }
      }
      return found;
    };
    const allPrivate = { "catalog.db": 0o600, "catalog.db-shm": 0o600, "catalog.db-wal": 0o600 };
    const first = await open();
    addSkill(first);
    expect(await modes()).toEqual(allPrivate);
    for (const name of Object.keys(allPrivate)) {
      await fs.chmod(path.join(context.configDir, name), 0o644);
    }
    await open();
    expect(await modes()).toEqual(allPrivate);
  });

  it("counts what the catalog holds", async () => {
    const db = await open();
    addSkill(db);
    addRevision(db);
    addInstallation(db);
    db.run("INSERT INTO object_refs VALUES (?, ?, ?)", "d".repeat(64), 7, NOW);
    db.run("INSERT INTO object_refs VALUES (?, ?, ?)", "e".repeat(64), 5, NOW);
    expect(db.getHealthCounts()).toEqual({
      skillCount: 1,
      revisionCount: 1,
      installationCount: 1,
      objectCount: 2,
      totalObjectBytes: 12,
    });
  });

  it("creates nothing in read-only mode", async () => {
    const missing = await open({ readonly: true });
    expect(missing.getHealth()).toMatchObject({
      initialized: false,
      suspended: false,
      schemaVersion: null,
      deviceId: null,
    });
    expect(() => missing.all("SELECT 1")).toThrow(
      expect.objectContaining({ code: "not-initialized" }),
    );
    expect(await fs.readdir(home.homeDir)).toEqual([]);

    await createCatalog();
    const db = await open({ readonly: true, migrations: WITH_NEXT });
    expect(db.getHealth()).toMatchObject({
      initialized: true,
      suspended: false,
      schemaVersion: CATALOG_SCHEMA_VERSION,
    });
    expect(() => db.setMeta("a", "b")).toThrow(expect.objectContaining({ code: "read-only" }));
    // A write disguised as a query is stopped by the connection itself.
    expect(() => db.all("DELETE FROM catalog_meta RETURNING key")).toThrow(
      expect.objectContaining({ code: "read-only" }),
    );
  });

  it("finishes creating a catalog whose very first open was interrupted", async () => {
    await fs.mkdir(context.configDir, { recursive: true });
    await fs.writeFile(context.catalogDbFile, "");
    expect((await open()).getHealth()).toMatchObject({ initialized: true, suspended: false });
  });

  it.each([
    ["objects", () => path.join(context.catalogObjectsDir, "ab")],
    ["manifests", () => path.join(context.catalogManifestsDir, "a.json")],
    ["backups", () => path.join(context.catalogBackupsDir, "catalog-v1.db")],
  ])("does not start over when only the database is gone, but not its %s", async (_, leftover) => {
    await fs.mkdir(path.dirname(leftover()), { recursive: true });
    await fs.writeFile(leftover(), "content");
    for (const isEmpty of [false, true]) {
      if (isEmpty) {
        await fs.writeFile(context.catalogDbFile, "");
      }
      const before = await fs.readdir(context.configDir, { recursive: true });
      for (const readonly of [true, false]) {
        const db = await open({ readonly });
        expect(db.getHealth()).toMatchObject({
          initialized: false,
          suspended: true,
          suspendReason: "catalog database is missing or empty while catalog artifacts exist",
        });
        expect(() => db.assertWritable()).toThrow(CatalogSuspendedError);
      }
      expect(await fs.readdir(context.configDir, { recursive: true })).toEqual(before);
    }
    expect((await fs.stat(context.catalogDbFile)).size).toBe(0);
  });

  it("is not kept from starting by empty directories, or by content elsewhere", async () => {
    await fs.mkdir(context.catalogBackupsDir, { recursive: true });
    await fs.mkdir(context.catalogObjectsDir, { recursive: true });
    await fs.writeFile(path.join(context.catalogObjectsDir, ".DS_Store"), "");
    expect((await open({ readonly: true })).suspended).toBe(false);
    const objectsDir = path.join(home.homeDir, "elsewhere");
    await fs.mkdir(path.join(objectsDir, "ab"), { recursive: true });
    expect((await open({ readonly: true, objectsDir })).suspended).toBe(true);
    expect((await open()).getHealth()).toMatchObject({ initialized: true, suspended: false });
  });

  it("refuses to work without write-ahead logging", async () => {
    const prepare = DatabaseSync.prototype.prepare;
    // What SQLite answers where it cannot share memory between processes.
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      return prepare.call(this, sql.replace("= WAL", "= DELETE"));
    });
    try {
      await expect(open()).rejects.toMatchObject({
        name: "CatalogDbError",
        code: "open-failed",
        message: expect.stringContaining("journal mode delete"),
      });
    } finally {
      spy.mockRestore();
    }
    expect((await open()).getHealth()).toMatchObject({ initialized: true, suspended: false });
  });

  it.skipIf(!IS_POSIX)("leaves the locks of other connections in this process alone", async () => {
    await createCatalog();
    // Not in WAL mode, where the lock on the file itself shows right away.
    tamper("PRAGMA journal_mode = DELETE");
    const reader = new DatabaseSync(context.catalogDbFile, { readOnly: true });
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT * FROM skills").all();
      const writeElsewhere = () =>
        execFileAsync(process.execPath, [
          "--no-warnings",
          "--input-type=module",
          "--eval",
          `import { DatabaseSync } from "node:sqlite";
           new DatabaseSync(process.argv[1]).exec("CREATE TABLE intruder (x)");`,
          context.catalogDbFile,
        ]);
      await expect(writeElsewhere()).rejects.toThrow(/database is locked/);
      (await open({ readonly: true })).close();
      await expect(writeElsewhere()).rejects.toThrow(/database is locked/);
    } finally {
      reader.close();
    }
  });

  it("recovers what a crashed process left in the write-ahead log", async () => {
    const db = await open();
    addSkill(db);
    // Copied while still open: the new row exists only in the log.
    const crashed = path.join(home.homeDir, "crashed.db");
    await fs.copyFile(context.catalogDbFile, crashed);
    await fs.copyFile(`${context.catalogDbFile}-wal`, `${crashed}-wal`);
    expect((await open({ dbFile: crashed })).getHealth()).toMatchObject({
      suspended: false,
      skillCount: 1,
    });
  });

  it("reports an environment failure instead of suspending the catalog", async () => {
    await fs.writeFile(context.configDir, "a file where the directory belongs");
    await expect(open()).rejects.toMatchObject({ name: "CatalogDbError", code: "open-failed" });
  });
});

describe("migrations", () => {
  /** Without the sidecars a test leaves behind by opening a backup. */
  const backups = async () =>
    (await fs.readdir(context.catalogBackupsDir).catch(() => [])).filter((name) =>
      name.endsWith(".db"),
    );

  it("backs up an existing catalog before upgrading it", async () => {
    const before = await open();
    addSkill(before);
    before.close();
    expect(await backups()).toEqual([]);

    const db = await open({ migrations: WITH_NEXT });
    expect(db.getHealth()).toMatchObject({
      schemaVersion: NEXT_VERSION,
      suspended: false,
      skillCount: 1,
    });
    expect(db.all("SELECT * FROM added_next")).toEqual([]);
    expect(eventTypes(db)).toEqual([...CREATED, "catalog_migrated"]);

    const [name, ...others] = await backups();
    expect(others).toEqual([]);
    expect(name).toMatch(
      new RegExp(`^catalog-v${CATALOG_SCHEMA_VERSION}-\\d{8}T\\d{9}Z-[0-9a-f]{8}\\.db$`),
    );
    const backupFile = path.join(context.catalogBackupsDir, name ?? "");
    if (IS_POSIX) {
      expect((await fs.stat(backupFile)).mode & 0o777).toBe(0o600);
    }
    const restored = await open({ dbFile: backupFile, readonly: true });
    expect(restored.integrityCheck()).toEqual({ ok: true, problems: [] });
    expect(restored.getHealth()).toMatchObject({
      schemaVersion: CATALOG_SCHEMA_VERSION,
      skillCount: 1,
    });

    db.close();
    await createCatalog({ migrations: WITH_NEXT });
    expect(await backups()).toHaveLength(1);
  });

  describe("from schema version 1", () => {
    const V1_ONLY = CATALOG_MIGRATIONS.slice(0, 1);

    /** A catalog of the first release, with a row in every table. */
    async function createV1(): Promise<void> {
      const db = await open({ migrations: V1_ONLY });
      addSkill(db);
      db.run(
        "INSERT INTO sources VALUES ('src-1', 'local-unmanaged', NULL, '/origin', 'reviewed', ?)",
        NOW,
      );
      addRevision(db, { source_id: "src-1" });
      addInstallation(db, { marker_nonce: "n".repeat(48), drift_state: "drifted" });
      db.run("INSERT INTO object_refs VALUES (?, ?, ?)", "d".repeat(64), 7, NOW);
      db.close();
    }

    const TABLES = ["skills", "sources", "skill_revisions", "managed_installations", "object_refs"];
    const rowsOf = (db: CatalogDatabase) =>
      Object.fromEntries(TABLES.map((table) => [table, db.all(`SELECT * FROM ${table}`)]));

    it("backs the catalog up, keeps every row and adds the marker status", async () => {
      await createV1();
      const before = await open({ migrations: V1_ONLY, readonly: true });
      expect(before.getHealth()).toMatchObject({ schemaVersion: 1, suspended: false });
      const rows = rowsOf(before);
      const deviceId = before.getMeta("device_id");
      before.close();

      const db = await open();
      expect(db.getHealth()).toMatchObject({
        schemaVersion: 2,
        suspended: false,
        deviceId,
        skillCount: 1,
        revisionCount: 1,
        installationCount: 1,
        objectCount: 1,
      });
      expect(rowsOf(db)).toEqual({
        ...rows,
        managed_installations: rows["managed_installations"]!.map((row) => ({
          ...row,
          last_marker_status: null,
        })),
      });
      expect(eventTypes(db)).toEqual(["catalog_initialized", "catalog_migrated"]);
      expect(db.integrityCheck()).toEqual({ ok: true, problems: [] });
      const setStatus = (status: string) =>
        db.run("UPDATE managed_installations SET last_marker_status = ?", status);
      setStatus("mismatch");
      expect(() => setStatus("forged")).toThrow(constraint(/CHECK constraint failed/));

      const [name, ...others] = await backups();
      expect(others).toEqual([]);
      expect(name).toMatch(/^catalog-v1-/);
      const backup = await open({
        dbFile: path.join(context.catalogBackupsDir, name ?? ""),
        migrations: V1_ONLY,
        readonly: true,
      });
      expect(backup.integrityCheck()).toEqual({ ok: true, problems: [] });
      expect(backup.getHealth()).toMatchObject({ schemaVersion: 1, suspended: false });
      expect(rowsOf(backup)).toEqual(rows);

      db.close();
      await createCatalog();
      expect(await backups()).toEqual([name]);
    });

    it("can be read before anything has upgraded it, and while it is suspended", async () => {
      await createV1();
      const read = async () => {
        const db = await open({ readonly: true });
        const store = new CatalogStore(db);
        const found = [
          store.getInstallation("inst-1"),
          store.findInstallationByRealPath("/skills/demo"),
          ...store.listInstallations({ skillId: "skill-1" }),
        ];
        const { schemaVersion, suspended } = db.getHealth();
        db.close();
        return { found, schemaVersion, suspended };
      };
      const installation = expect.objectContaining({
        installationId: "inst-1",
        driftState: "drifted",
        lastMarkerStatus: null,
      });
      const found = [installation, installation, installation];
      expect(await read()).toEqual({ found, schemaVersion: 1, suspended: false });
      expect(await backups()).toEqual([]);

      const db = await open({ migrations: V1_ONLY });
      db.suspend("for the test");
      db.close();
      // Even a writable open does not upgrade a suspended catalog.
      (await open()).close();
      expect(await read()).toEqual({ found, schemaVersion: 1, suspended: true });
    });
  });

  it("rolls a failed upgrade back and keeps the old version readable", async () => {
    await createCatalog();
    const broken: CatalogMigration = {
      version: NEXT_VERSION,
      description: "fails halfway",
      up: (db) => {
        db.exec("CREATE TABLE half_done (id TEXT)");
        db.exec("this is not SQL");
      },
    };
    const failed = await open({ migrations: [...CATALOG_MIGRATIONS, broken] });
    expect(failed.getHealth()).toMatchObject({
      schemaVersion: CATALOG_SCHEMA_VERSION,
      suspended: true,
      suspendReason: expect.stringContaining("syntax error"),
    });
    expect(() => addSkill(failed)).toThrow(CatalogSuspendedError);
    expect(await backups()).toHaveLength(1);
    failed.close();

    // Not recorded in the file: a fixed release can upgrade it.
    const fixed = await open({ migrations: WITH_NEXT });
    expect(fixed.getHealth()).toMatchObject({ schemaVersion: NEXT_VERSION, suspended: false });
    expect(fixed.all("SELECT name FROM sqlite_schema WHERE name = 'half_done'")).toEqual([]);
  });

  it("does not upgrade when the backup cannot be written", async () => {
    await createCatalog();
    await fs.writeFile(context.catalogBackupsDir, "in the way");
    const db = await open({ migrations: WITH_NEXT });
    expect(db.getHealth()).toMatchObject({
      schemaVersion: CATALOG_SCHEMA_VERSION,
      suspended: true,
    });
  });

  it("fails closed on a schema from a newer release", async () => {
    await createCatalog({ migrations: WITH_NEXT });
    const db = await open();
    expect(db.getHealth()).toMatchObject({
      initialized: true,
      schemaVersion: NEXT_VERSION,
      suspended: true,
      suspendReason: expect.stringContaining(`version ${NEXT_VERSION} is newer`),
    });
    expect(() => db.assertWritable()).toThrow(CatalogSuspendedError);
    await expect(db.runMigrations()).rejects.toBeInstanceOf(CatalogSuspendedError);
    db.close();

    // Neither wiped nor downgraded, and not marked in the file either.
    expect((await open({ migrations: WITH_NEXT })).getHealth()).toMatchObject({
      schemaVersion: NEXT_VERSION,
      suspended: false,
    });
  });

  it("fails closed on a migration history with a gap", async () => {
    await createCatalog({ migrations: WITH_NEXT });
    tamper("DELETE FROM schema_migrations WHERE version = 1");
    const db = await open({ migrations: WITH_NEXT });
    expect(db.suspendReason).toContain("unexpected migration history");
  });

  it("rejects migrations that are not numbered 1, 2, 3, ...", async () => {
    await expect(open({ migrations: [NEXT] })).rejects.toMatchObject({
      code: "invalid-migrations",
    });
  });

  it("falls back to VACUUM INTO where node:sqlite has no backup()", async () => {
    const db = await open();
    addSkill(db);
    db.close();
    vi.resetModules();
    vi.doMock("node:sqlite", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:sqlite")>()),
      backup: undefined,
    }));
    try {
      const older = await import("../../src/core/catalog/db.js");
      const upgraded = await older.openCatalogDatabase({
        dbFile: context.catalogDbFile,
        backupsDir: context.catalogBackupsDir,
        migrations: WITH_NEXT,
      });
      expect(upgraded.getHealth()).toMatchObject({ schemaVersion: NEXT_VERSION, suspended: false });
      upgraded.close();
    } finally {
      vi.doUnmock("node:sqlite");
      vi.resetModules();
    }
    const [name] = await backups();
    const backupFile = path.join(context.catalogBackupsDir, name ?? "");
    if (IS_POSIX) {
      expect((await fs.stat(backupFile)).mode & 0o777).toBe(0o600);
    }
    const restored = await open({ dbFile: backupFile, readonly: true });
    expect(restored.getHealth()).toMatchObject({
      schemaVersion: CATALOG_SCHEMA_VERSION,
      skillCount: 1,
    });
  });
});

describe("backupTo", () => {
  it("never replaces an existing file", async () => {
    const db = await open();
    const target = path.join(home.homeDir, "precious.db");
    await fs.writeFile(target, "precious");
    await expect(db.backupTo(target)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(target, "utf8")).toBe("precious");
  });
});

describe("damaged files", () => {
  /** Opens a damaged file and proves that nothing was changed by it. */
  async function expectSuspendedUntouched(reason: RegExp): Promise<CatalogDatabase> {
    const before = await fs.readFile(context.catalogDbFile);
    const db = await open();
    expect(db.getHealth()).toMatchObject({
      suspended: true,
      suspendReason: expect.stringMatching(reason),
    });
    expect(() => db.assertWritable()).toThrow(CatalogSuspendedError);
    expect(() => db.setMeta("a", "b")).toThrow(CatalogSuspendedError);
    expect(() => db.exec("CREATE TABLE t (x)")).toThrow(CatalogSuspendedError);
    expect(() => db.transaction(() => 1)).toThrow(CatalogSuspendedError);
    expect(db.suspend("again")).toBe(false);
    expect(db.integrityCheck().ok).toBe(false);
    db.close();
    expect((await fs.readFile(context.catalogDbFile)).equals(before)).toBe(true);
    return db;
  }

  it("suspends on a file that is not a SQLite database", async () => {
    await fs.mkdir(context.configDir, { recursive: true });
    for (const content of ["x", "definitely not a database ".repeat(500)]) {
      await fs.writeFile(context.catalogDbFile, content);
      await expectSuspendedUntouched(/not a SQLite database/);
      expect(await fs.readdir(context.configDir)).toEqual(["catalog.db"]);
    }
  });

  it("suspends on a truncated or overwritten database", async () => {
    const db = await open();
    for (let index = 0; index < 200; index += 1) {
      addSkill(db, `skill-${index}`);
    }
    db.close();
    const healthy = await fs.readFile(context.catalogDbFile);
    const truncated = healthy.subarray(0, healthy.length / 2);
    const scribbled = Buffer.from(healthy);
    scribbled.fill(0xff, healthy.length - 8192);
    for (const damaged of [truncated, scribbled]) {
      await fs.writeFile(context.catalogDbFile, damaged);
      await expectSuspendedUntouched(/integrity check failed/);
    }
  });

  it("suspends on a SQLite database of another application", async () => {
    await fs.mkdir(context.configDir, { recursive: true });
    tamper("CREATE TABLE bookmarks (url TEXT); INSERT INTO bookmarks VALUES ('kept')");
    const before = await fs.readFile(context.catalogDbFile);
    const db = await open();
    expect(db.suspendReason).toContain("not a skill catalog");
    expect(db.getHealth()).toMatchObject({ initialized: false, suspended: true });
    db.close();
    expect((await fs.readFile(context.catalogDbFile)).equals(before)).toBe(true);
  });

  it("does not let SQLite discard a write-ahead log whose database is gone", async () => {
    await createCatalog();
    const wal = `${context.catalogDbFile}-wal`;
    await fs.writeFile(wal, "committed transactions");
    await fs.rm(context.catalogDbFile);
    expect((await open()).suspendReason).toContain("write-ahead log");
    await fs.writeFile(context.catalogDbFile, "");
    expect((await open()).suspendReason).toContain("write-ahead log");
    expect(await fs.readFile(wal, "utf8")).toBe("committed transactions");
  });

  it("suspends when the path is not a file", async () => {
    await fs.mkdir(path.join(context.catalogDbFile, "child"), { recursive: true });
    expect((await open()).suspendReason).toContain("not a regular file");
  });
});

describe("suspend", () => {
  it("records the suspension so that later opens and other handles obey it", async () => {
    const db = await open();
    const other = await open();
    expect(db.suspend("fsck found missing objects")).toBe(true);
    expect(db.suspend("a later reason")).toBe(false);
    expect(eventTypes(db)).toEqual([...CREATED, "catalog_suspended"]);
    expect(() => addSkill(db)).toThrow(CatalogSuspendedError);
    expect(() => db.all("DELETE FROM catalog_meta RETURNING key")).toThrow(CatalogDbError);

    expect(() => addSkill(other)).toThrow("fsck found missing objects");
    db.close();
    other.close();

    const reopened = await open({ migrations: WITH_NEXT });
    expect(reopened.getHealth()).toMatchObject({
      suspended: true,
      suspendReason: "fsck found missing objects",
      // A suspended catalog is not upgraded either.
      schemaVersion: CATALOG_SCHEMA_VERSION,
    });
  });

  it("fails the surrounding transaction", async () => {
    const db = await openMemory();
    expect(() =>
      db.transaction(() => {
        addSkill(db);
        expect(db.suspend("found damage")).toBe(false);
      }),
    ).toThrow(CatalogSuspendedError);
    expect(db.getHealth()).toMatchObject({ suspended: true, skillCount: 0 });
  });
});

describe("withCatalogLock", () => {
  it("serializes callers in this process and releases the lock", async () => {
    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withCatalogLock(
          context,
          async () => {
            active += 1;
            max = Math.max(max, active);
            await sleep(3);
            active -= 1;
          },
          { retryIntervalMs: 2 },
        ),
      ),
    );
    expect(max).toBe(1);
    expect(await fs.readdir(context.locksDir)).toEqual([]);
  });

  it("times out while another caller holds it", async () => {
    await withCatalogLock(context, async () => {
      await expect(
        withCatalogLock(context, async () => "never", { timeoutMs: 40, retryIntervalMs: 5 }),
      ).rejects.toBeInstanceOf(FileLockTimeoutError);
    });
  });

  it("lets separate processes create and update one catalog", async () => {
    const moduleUrl = pathToFileURL(path.resolve("src/core/catalog/db.ts")).href;
    // The pause between reading and writing loses updates as soon as two overlap.
    const script = `
      import { openCatalogDatabase, withCatalogLock } from ${JSON.stringify(moduleUrl)};
      const [dbFile, backupsDir, catalogLockFile] = process.argv.slice(-3);
      for (let i = 0; i < 5; i += 1) {
        await withCatalogLock({ catalogLockFile }, async () => {
          const db = await openCatalogDatabase({ dbFile, backupsDir });
          const value = Number(db.getMeta("counter") ?? "0");
          await new Promise((resolve) => setTimeout(resolve, 2));
          db.setMeta("counter", String(value + 1));
          db.close();
        }, { retryIntervalMs: 3 });
      }`;
    const args = ["--import", "tsx", "--input-type=module", "-e", script, "--"];
    const paths = [context.catalogDbFile, context.catalogBackupsDir, context.catalogLockFile];
    await Promise.all(
      [1, 2, 3].map(() =>
        execFileAsync(process.execPath, [...args, ...paths], { timeout: 30_000 }),
      ),
    );
    const db = await open();
    expect(db.getMeta("counter")).toBe("15");
    expect(eventTypes(db)).toEqual(CREATED);
  }, 40_000);
});
