import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
// A namespace import on purpose: `backup` only exists since Node 22.16, and a
// named import of a missing export would stop older 22.x from loading this file.
import * as sqlite from "node:sqlite";
import type { CatalogHealthDto } from "../../shared/contracts/catalog.js";
import type { AppContext } from "../storage/app-context.js";
import { withFileLock, type FileLockOptions } from "../storage/atomic.js";
import { CATALOG_MIGRATIONS, insertCatalogEvent, type CatalogMigration } from "./schema.js";

export type CatalogDbErrorCode =
  | "closed"
  | "not-initialized"
  | "read-only"
  | "suspended"
  | "busy"
  | "constraint"
  | "corrupt"
  | "sqlite-error"
  | "open-failed"
  | "nested-transaction"
  | "async-transaction"
  | "invalid-migrations"
  | "migration-failed";

export class CatalogDbError extends Error {
  constructor(
    readonly code: CatalogDbErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CatalogDbError";
  }
}

/** Mutations are refused because the catalog cannot be trusted as it is. */
export class CatalogSuspendedError extends CatalogDbError {
  constructor(readonly reason: string) {
    super("suspended", `the skill catalog is suspended: ${reason}`);
    this.name = "CatalogSuspendedError";
  }
}

export type SqlValue = null | number | bigint | string | Uint8Array;
export type SqlRow = Record<string, SqlValue>;

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface CatalogStatement {
  get<T = SqlRow>(...params: SqlValue[]): T | undefined;
  all<T = SqlRow>(...params: SqlValue[]): T[];
  run(...params: SqlValue[]): SqlRunResult;
}

export interface IntegrityCheckResult {
  ok: boolean;
  /** What SQLite reported; empty when `ok`. */
  problems: string[];
}

/**
 * All that higher layers may use of the SQL engine, so none of them depends
 * on `node:sqlite`. `get`, `all` and `run` prepare and execute in one step.
 * Engine errors surface as `CatalogDbError`.
 */
export interface CatalogDb {
  readonly isOpen: boolean;
  /** Runs statements without parameters. Counts as a mutation. */
  exec(sql: string): void;
  prepare(sql: string): CatalogStatement;
  get<T = SqlRow>(sql: string, ...params: SqlValue[]): T | undefined;
  all<T = SqlRow>(sql: string, ...params: SqlValue[]): T[];
  run(sql: string, ...params: SqlValue[]): SqlRunResult;
  /**
   * Runs `fn` between BEGIN IMMEDIATE and COMMIT and rolls back if it throws.
   * `fn` must be synchronous, and transactions do not nest.
   */
  transaction<T>(fn: () => T): T;
  /** Writes a consistent copy to a path that must not exist yet. */
  backupTo(destPath: string): Promise<void>;
  /** Never throws for damage: whatever is wrong is listed in `problems`. */
  integrityCheck(): IntegrityCheckResult;
  close(): void;
}

export interface CatalogHealthCounts {
  skillCount: number;
  revisionCount: number;
  installationCount: number;
  objectCount: number;
  totalObjectBytes: number;
}

export interface CatalogMigrationResult {
  fromVersion: number;
  toVersion: number;
  /** Copy taken before upgrading an existing catalog; null when none was needed. */
  backupPath: string | null;
}

export interface OpenCatalogDatabaseOptions {
  /** Path of the database file, or ":memory:". */
  dbFile: string;
  backupsDir: string;
  /**
   * Where the content lives that the database describes; by default beside it,
   * as `AppContext` lays them out. If anything is left there, a missing or empty
   * database was lost and is not a new one.
   */
  objectsDir?: string;
  manifestsDir?: string;
  /** Defaults to `CATALOG_MIGRATIONS`. */
  migrations?: readonly CatalogMigration[];
  /** Creates, migrates and changes nothing; a missing file is "not initialized". */
  readonly?: boolean;
}

const MEMORY_DB = ":memory:";
const IS_POSIX = process.platform !== "win32";
const PRIVATE_FILE_MODE = 0o600;
const BUSY_TIMEOUT_MS = 5_000;
/** Every SQLite database starts with a header of this size. */
const SQLITE_HEADER_BYTES = 100;
const NOT_A_DATABASE = "the file is not a SQLite database";

// Primary SQLite result codes (the low byte of `errcode`).
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_CONSTRAINT = 19;
const SQLITE_NOTADB = 26;

/**
 * Runs `fn` while holding the machine-wide catalog lock, for every change that
 * spans the database and the object store, and for opening a catalog that may
 * still have to be created or migrated.
 *
 * LOCK ORDER: when both global locks are needed, acquisition is ALWAYS
 * `operations.lock` -> `catalog.lock`. Code already holding the catalog lock
 * must never wait for `OperationJournal.withOperationLock`; the reverse order
 * would deadlock against an operation that updates the catalog.
 *
 * Like `withFileLock` it is not reentrant: do not nest it.
 */
export function withCatalogLock<T>(
  context: Pick<AppContext, "catalogLockFile">,
  fn: () => Promise<T>,
  lockOpts: FileLockOptions = {},
): Promise<T> {
  return withFileLock(context.catalogLockFile, fn, lockOpts);
}

/** Primary result code of an error thrown by `node:sqlite`, or null for any other. */
function sqliteCodeOf(error: unknown): number | null {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  return typeof errcode === "number" ? errcode & 0xff : null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Wraps engine errors; everything else, such as a bad argument, passes through. */
function translateError(error: unknown): unknown {
  const sqliteCode = sqliteCodeOf(error);
  if (sqliteCode === null || error instanceof CatalogDbError) {
    return error;
  }
  const code: CatalogDbErrorCode =
    sqliteCode === SQLITE_BUSY || sqliteCode === SQLITE_LOCKED
      ? "busy"
      : sqliteCode === SQLITE_READONLY
        ? "read-only"
        : sqliteCode === SQLITE_CORRUPT || sqliteCode === SQLITE_NOTADB
          ? "corrupt"
          : sqliteCode === SQLITE_CONSTRAINT
            ? "constraint"
            : "sqlite-error";
  return new CatalogDbError(code, messageOf(error), { cause: error });
}

function checkIntegrity(native: sqlite.DatabaseSync): IntegrityCheckResult {
  try {
    const problems = native
      .prepare("PRAGMA integrity_check")
      .all()
      .map((row) => String(row["integrity_check"]))
      .filter((line) => line !== "ok");
    return { ok: problems.length === 0, problems };
  } catch (error) {
    const code = sqliteCodeOf(error);
    if (code !== SQLITE_CORRUPT && code !== SQLITE_NOTADB) {
      throw error;
    }
    return { ok: false, problems: [code === SQLITE_NOTADB ? NOT_A_DATABASE : messageOf(error)] };
  }
}

function hasTable(native: sqlite.DatabaseSync, table: string): boolean {
  return (
    native.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

function readMeta(native: sqlite.DatabaseSync, key: string): string | null {
  if (!hasTable(native, "catalog_meta")) {
    return null;
  }
  const row = native.prepare("SELECT value FROM catalog_meta WHERE key = ?").get(key);
  return row === undefined ? null : String(row["value"]);
}

function persistedSuspendReason(native: sqlite.DatabaseSync): string | null {
  return readMeta(native, "suspended") === "true"
    ? readMeta(native, "suspend_reason") || "suspended without a recorded reason"
    : null;
}

/** Why a database must not be written to, or null when it is a healthy catalog. */
function findSuspendReason(native: sqlite.DatabaseSync, latestVersion: number): string | null {
  const integrity = checkIntegrity(native);
  if (!integrity.ok) {
    return `integrity check failed: ${integrity.problems.slice(0, 3).join("; ")}`;
  }
  if (!hasTable(native, "schema_migrations")) {
    const foreign = native
      .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1")
      .get();
    // No tables at all is what a crash during the very first open leaves.
    return foreign === undefined ? null : "the file is a SQLite database but not a skill catalog";
  }
  const versions = native
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => Number(row["version"]));
  const newest = versions.at(-1) ?? 0;
  if (newest > latestVersion) {
    return (
      `schema version ${newest} is newer than the supported version ${latestVersion}; ` +
      "update agent-skill-hub to use this catalog"
    );
  }
  if (versions.some((version, index) => version !== index + 1)) {
    return `unexpected migration history: ${versions.join(", ")}`;
  }
  return persistedSuspendReason(native);
}

interface CatalogDatabaseInit {
  /** Null when there is no database to talk to: nothing created yet, or unusable. */
  native: sqlite.DatabaseSync | null;
  dbFile: string;
  backupsDir: string;
  migrations: readonly CatalogMigration[];
  readonly: boolean;
  suspendReason: string | null;
}

/**
 * An open catalog. Obtain one from `openCatalogDatabase`.
 *
 * A suspended catalog still answers reads as far as its file allows but
 * refuses every mutation, and nothing here ever repairs, resets or replaces a
 * damaged file. The suspension flag is re-read before each write, so a
 * suspension recorded by one process also stops the others.
 */
export class CatalogDatabase implements CatalogDb {
  readonly dbFile: string;
  readonly readonly: boolean;
  private readonly native: sqlite.DatabaseSync | null;
  private readonly backupsDir: string;
  private readonly migrations: readonly CatalogMigration[];
  private reason: string | null;
  private inTransaction = false;
  private closed = false;

  constructor(init: CatalogDatabaseInit) {
    this.native = init.native;
    this.dbFile = init.dbFile;
    this.backupsDir = init.backupsDir;
    this.migrations = init.migrations;
    this.readonly = init.readonly;
    this.reason = null;
    if (init.suspendReason !== null) {
      this.enterSuspension(init.suspendReason);
    }
  }

  get isOpen(): boolean {
    return !this.closed && this.native !== null;
  }

  get suspended(): boolean {
    return this.reason !== null;
  }

  get suspendReason(): string | null {
    return this.reason;
  }

  /** Newest applied migration, or null before the catalog was initialized. */
  getSchemaVersion(): number | null {
    return this.guard(() => {
      const native = this.connection();
      if (!hasTable(native, "schema_migrations")) {
        return null;
      }
      const row = native.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
      const version = row?.["version"] ?? null;
      return version === null ? null : Number(version);
    });
  }

  /** Throws unless mutations are allowed right now. */
  assertWritable(): void {
    // Inside a transaction the write lock keeps other processes from changing it.
    if (this.reason === null && this.isOpen && !this.inTransaction) {
      const persisted = this.guard(() => persistedSuspendReason(this.connection()));
      if (persisted !== null) {
        this.enterSuspension(persisted);
      }
    }
    if (this.reason !== null) {
      throw new CatalogSuspendedError(this.reason);
    }
    if (this.readonly) {
      throw new CatalogDbError("read-only", "the skill catalog was opened read-only");
    }
    this.connection();
  }

  exec(sql: string): void {
    this.assertWritable();
    this.guard(() => this.connection().exec(sql));
  }

  prepare(sql: string): CatalogStatement {
    const statement = this.guard(() => this.connection().prepare(sql));
    const query = <T>(fn: () => T): T =>
      this.guard(() => {
        this.connection();
        return fn();
      });
    return {
      get: <T>(...params: SqlValue[]) => query(() => statement.get(...params) as T | undefined),
      all: <T>(...params: SqlValue[]) => query(() => statement.all(...params) as T[]),
      run: (...params) => {
        this.assertWritable();
        const { changes, lastInsertRowid } = query(() => statement.run(...params));
        return { changes: Number(changes), lastInsertRowid: Number(lastInsertRowid) };
      },
    };
  }

  get<T = SqlRow>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.prepare(sql).get<T>(...params);
  }

  all<T = SqlRow>(sql: string, ...params: SqlValue[]): T[] {
    return this.prepare(sql).all<T>(...params);
  }

  run(sql: string, ...params: SqlValue[]): SqlRunResult {
    // Before preparing, which already fails with another error on a damaged file.
    this.assertWritable();
    return this.prepare(sql).run(...params);
  }

  transaction<T>(fn: () => T): T {
    if (this.inTransaction) {
      throw new CatalogDbError("nested-transaction", "catalog transactions do not nest");
    }
    this.assertWritable();
    const native = this.connection();
    this.guard(() => native.exec("BEGIN IMMEDIATE"));
    try {
      // Waiting for the write lock may have outlasted another process's suspension.
      this.assertWritable();
      this.inTransaction = true;
      const result = fn();
      if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
        void Promise.resolve(result).catch(() => undefined);
        throw new CatalogDbError(
          "async-transaction",
          "a catalog transaction callback must be synchronous",
        );
      }
      this.assertWritable();
      this.guard(() => native.exec("COMMIT"));
      return result;
    } catch (error) {
      try {
        native.exec("ROLLBACK");
      } catch {
        // SQLite already rolled back by itself, e.g. when the disk is full.
      }
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  async backupTo(destPath: string): Promise<void> {
    const native = this.connection();
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    // Created up front so the copy is private from its first byte and an
    // existing file is never replaced. Both methods accept an empty target.
    await (await fs.open(destPath, "wx", PRIVATE_FILE_MODE)).close();
    try {
      if (typeof sqlite.backup === "function") {
        await sqlite.backup(native, destPath);
      } else {
        native.prepare("VACUUM INTO ?").run(destPath);
      }
      if (IS_POSIX) {
        await fs.chmod(destPath, PRIVATE_FILE_MODE);
      }
      const handle = await fs.open(destPath, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await fs.rm(destPath, { force: true }).catch(() => undefined);
      throw translateError(error);
    }
  }

  integrityCheck(): IntegrityCheckResult {
    if (this.native === null && this.reason !== null) {
      return { ok: false, problems: [this.reason] };
    }
    try {
      return checkIntegrity(this.connection());
    } catch (error) {
      throw translateError(error);
    }
  }

  close(): void {
    if (this.isOpen) {
      this.native?.close();
    }
    this.closed = true;
  }

  /**
   * Applies every pending migration in one transaction, after copying an
   * already initialized database into `backupsDir`. On failure the database is
   * back at its previous version. `openCatalogDatabase` calls this.
   */
  async runMigrations(): Promise<CatalogMigrationResult> {
    this.assertWritable();
    const fromVersion = this.getSchemaVersion() ?? 0;
    const pendingFrom = (version: number) =>
      this.migrations.filter((migration) => migration.version > version);
    if (pendingFrom(fromVersion).length === 0) {
      return { fromVersion, toVersion: fromVersion, backupPath: null };
    }
    let backupPath: string | null = null;
    try {
      if (fromVersion > 0 && this.dbFile !== MEMORY_DB) {
        backupPath = path.join(this.backupsDir, backupFileName(fromVersion));
        await this.backupTo(backupPath);
      }
      const toVersion = this.transaction(() => {
        const current = this.getSchemaVersion() ?? 0;
        const pending = pendingFrom(current);
        if (current !== fromVersion && pending.length > 0) {
          throw new CatalogDbError("busy", "another process is migrating the catalog");
        }
        for (const migration of pending) {
          migration.up(this);
          this.run(
            "INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)",
            migration.version,
            migration.description,
            new Date().toISOString(),
          );
          if (migration.version > 1) {
            insertCatalogEvent(this, {
              eventType: "catalog_migrated",
              detail: { fromVersion: migration.version - 1, toVersion: migration.version },
            });
          }
        }
        return pending.at(-1)?.version ?? current;
      });
      return { fromVersion, toVersion, backupPath };
    } catch (error) {
      if (
        error instanceof CatalogSuspendedError ||
        (error instanceof CatalogDbError && error.code === "busy")
      ) {
        throw error;
      }
      throw new CatalogDbError(
        "migration-failed",
        `migrating the catalog from schema version ${fromVersion} failed: ${messageOf(error)}`,
        { cause: error },
      );
    }
  }

  getMeta(key: string): string | null {
    return this.guard(() => readMeta(this.connection(), key));
  }

  setMeta(key: string, value: string): void {
    this.run(
      `INSERT INTO catalog_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  /**
   * Stops all further mutations. Returns whether the suspension was recorded
   * in the database; this handle is suspended either way. Call it outside a
   * transaction: inside one nothing is recorded, and the transaction fails.
   */
  suspend(reason: string): boolean {
    if (this.reason !== null) {
      return false;
    }
    let persisted = false;
    try {
      this.transaction(() => {
        this.setMeta("suspended", "true");
        this.setMeta("suspend_reason", reason);
        insertCatalogEvent(this, { eventType: "catalog_suspended", detail: { reason } });
      });
      persisted = true;
    } catch {
      // Whatever prevented recording it is no reason to keep accepting writes.
    }
    this.enterSuspension(reason);
    return persisted;
  }

  /** All zero before the catalog was initialized. */
  getHealthCounts(): CatalogHealthCounts {
    const row =
      this.getSchemaVersion() === null
        ? undefined
        : this.get<CatalogHealthCounts>(
            `SELECT (SELECT COUNT(*) FROM skills) AS skillCount,
                    (SELECT COUNT(*) FROM skill_revisions) AS revisionCount,
                    (SELECT COUNT(*) FROM managed_installations) AS installationCount,
                    (SELECT COUNT(*) FROM object_refs) AS objectCount,
                    (SELECT COALESCE(SUM(size_bytes), 0) FROM object_refs) AS totalObjectBytes`,
          );
    return {
      skillCount: row?.skillCount ?? 0,
      revisionCount: row?.revisionCount ?? 0,
      installationCount: row?.installationCount ?? 0,
      objectCount: row?.objectCount ?? 0,
      totalObjectBytes: row?.totalObjectBytes ?? 0,
    };
  }

  /** Works in every state but closed; what a damaged file cannot answer is null or zero. */
  getHealth(): CatalogHealthDto {
    const read = <T>(fn: () => T, fallback: T): T => {
      if (this.native === null) {
        return fallback;
      }
      try {
        return fn();
      } catch (error) {
        // Damage found by the read itself has suspended this handle by now.
        if (this.reason === null) {
          throw error;
        }
        return fallback;
      }
    };
    this.assertNotClosed();
    const schemaVersion = read(() => this.getSchemaVersion(), null);
    const deviceId = read(() => this.getMeta("device_id"), null);
    const counts = read(() => this.getHealthCounts(), {
      skillCount: 0,
      revisionCount: 0,
      installationCount: 0,
      objectCount: 0,
      totalObjectBytes: 0,
    });
    return {
      initialized: schemaVersion !== null,
      suspended: this.suspended,
      suspendReason: this.reason,
      schemaVersion,
      deviceId,
      ...counts,
    };
  }

  /**
   * Suspends this handle without touching the file. For a problem that may be
   * gone next time, such as a failed migration, or one already recorded.
   */
  enterSuspension(reason: string): void {
    this.reason ??= reason;
    try {
      // Also covers statements that write through `get` or `all`.
      this.native?.exec("PRAGMA query_only = ON");
    } catch {
      // `assertWritable` refuses writes regardless.
    }
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new CatalogDbError("closed", "the skill catalog is closed");
    }
  }

  private connection(): sqlite.DatabaseSync {
    this.assertNotClosed();
    if (this.native === null) {
      throw this.reason === null
        ? new CatalogDbError("not-initialized", "the skill catalog has not been created yet")
        : new CatalogSuspendedError(this.reason);
    }
    return this.native;
  }

  /** Translates engine errors; damage discovered while running suspends this handle. */
  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      const translated = translateError(error);
      if (translated instanceof CatalogDbError && translated.code === "corrupt") {
        this.enterSuspension(`the database is damaged: ${translated.message}`);
      }
      throw translated;
    }
  }
}

function backupFileName(version: number): string {
  const timestamp = new Date().toISOString().replace(/[-:.]/g, "");
  return `catalog-v${version}-${timestamp}-${randomBytes(4).toString("hex")}.db`;
}

const LOST_DATABASE = "catalog database is missing or empty while catalog artifacts exist";

type DatabaseFileState = { state: "absent" | "database" } | { state: "unusable"; reason: string };

async function statOrNull(filePath: string) {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Classifies the file without involving SQLite, which would happily write into
 * an empty file and deletes a write-ahead log it finds next to one.
 *
 * It must not open the file either: closing any descriptor of a database makes
 * POSIX drop the locks that other connections of this process hold on it.
 * Whether the content is a database is therefore left to `inspectDatabase`.
 */
async function probeDatabaseFile(dbFile: string): Promise<DatabaseFileState> {
  const stats = await statOrNull(dbFile);
  // Before looking at the size, which Windows reports as 0 for a directory.
  if (stats !== null && !stats.isFile()) {
    return { state: "unusable", reason: `${dbFile} is not a regular file` };
  }
  if (stats === null || stats.size === 0) {
    const wal = await statOrNull(`${dbFile}-wal`);
    return wal === null || wal.size === 0
      ? { state: "absent" }
      : {
          state: "unusable",
          reason: `${dbFile} is missing or empty, but its write-ahead log still holds data`,
        };
  }
  // SQLite takes a file of a single byte for an empty database.
  return stats.size < SQLITE_HEADER_BYTES
    ? { state: "unusable", reason: NOT_A_DATABASE }
    : { state: "database" };
}

/** Hidden entries, such as `.DS_Store`, prove nothing. */
async function hasVisibleEntries(dirPath: string): Promise<boolean> {
  try {
    return (await fs.readdir(dirPath)).some((name) => !name.startsWith("."));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    // Unreadable is not empty.
    throw error;
  }
}

/**
 * Like `probeDatabaseFile`, but tells a catalog that was never created from one
 * whose database is gone. Starting over in the latter case would disown every
 * stored revision and every managed installation without a word.
 */
async function probeCatalogFile(
  opts: Pick<OpenCatalogDatabaseOptions, "dbFile" | "backupsDir" | "objectsDir" | "manifestsDir">,
): Promise<DatabaseFileState> {
  const { dbFile } = opts;
  const file = await probeDatabaseFile(dbFile);
  if (file.state !== "absent") {
    return file;
  }
  const stateDir = path.dirname(dbFile);
  for (const dirPath of [
    opts.objectsDir ?? path.join(stateDir, "objects", "sha256"),
    opts.manifestsDir ?? path.join(stateDir, "manifests", "v1"),
    opts.backupsDir,
  ]) {
    if (await hasVisibleEntries(dirPath)) {
      // Readers take no lock, so the very first import may have created all of
      // it just now. It creates the database first.
      const again = await probeDatabaseFile(dbFile);
      return again.state === "absent" ? { state: "unusable", reason: LOST_DATABASE } : again;
    }
  }
  return file;
}

/** Existing files only; SQLite gives new sidecars the mode of the database file. */
async function restrictFileModes(dbFile: string): Promise<void> {
  if (!IS_POSIX) {
    return;
  }
  for (const filePath of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    await fs.chmod(filePath, PRIVATE_FILE_MODE).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }
}

function connect(dbFile: string, opts: { readOnly: boolean }): sqlite.DatabaseSync {
  const native = new sqlite.DatabaseSync(dbFile, { readOnly: opts.readOnly });
  try {
    // First, so that the statements below already wait for other processes.
    native.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // Only newer Node versions have it.
    if (typeof native.enableDefensive === "function") {
      native.enableDefensive(true);
    }
    return native;
  } catch (error) {
    native.close();
    throw error;
  }
}

function configureWritable(native: sqlite.DatabaseSync, inMemory: boolean): void {
  // SQLite reports the mode it ended up in instead of failing, for example on a
  // filesystem without shared memory. Readers would then block writers.
  const mode = native.prepare("PRAGMA journal_mode = WAL").get()?.["journal_mode"];
  if (!inMemory && mode !== "wal") {
    throw new CatalogDbError(
      "open-failed",
      `the catalog needs write-ahead logging, but SQLite uses journal mode ${String(mode)} here`,
    );
  }
  native.exec("PRAGMA synchronous = FULL");
  native.exec("PRAGMA foreign_keys = ON");
  // Otherwise INSERT OR REPLACE deletes a revision without firing its trigger.
  native.exec("PRAGMA recursive_triggers = ON");
}

/**
 * Opens a database that already exists for reading and looks for a reason not
 * to write to it. A read-only connection cannot alter what it inspects: it
 * neither checkpoints the write-ahead log nor converts the journal mode. That is
 * why a writable open inspects through a connection of its own first. Closing
 * that one is safe, since SQLite keeps the locks of its other connections.
 */
function inspectDatabase(
  dbFile: string,
  latestVersion: number,
  readonly: boolean,
): { native: sqlite.DatabaseSync; suspendReason: string | null } {
  const inspect = (readOnly: boolean) => {
    const native = connect(dbFile, { readOnly });
    try {
      return { native, suspendReason: findSuspendReason(native, latestVersion) };
    } catch (error) {
      native.close();
      throw error;
    }
  };
  try {
    return inspect(true);
  } catch (error) {
    // A crash during the very first open leaves a rollback journal, which only
    // a writable connection may replay.
    if (readonly || sqliteCodeOf(error) !== SQLITE_READONLY) {
      throw error;
    }
    return inspect(false);
  }
}

function assertMigrations(migrations: readonly CatalogMigration[]): void {
  if (
    migrations.length === 0 ||
    migrations.some((migration, index) => migration.version !== index + 1)
  ) {
    throw new CatalogDbError(
      "invalid-migrations",
      "catalog migrations must be numbered 1, 2, 3, ... in order",
    );
  }
}

/**
 * Opens the catalog, creating or upgrading it unless `readonly` is set. Hold
 * `withCatalogLock` for a writable open, so that no other process writes
 * between the pre-upgrade backup and the upgrade.
 *
 * Whatever state the file is in, it is reported rather than thrown: a damaged,
 * foreign or newer database yields a suspended handle and stays byte for byte
 * as it was found. Only failures around it, such as missing permissions or a
 * database that stays locked, reject with `CatalogDbError`.
 */
export async function openCatalogDatabase(
  opts: OpenCatalogDatabaseOptions,
): Promise<CatalogDatabase> {
  const { dbFile, backupsDir, migrations = CATALOG_MIGRATIONS, readonly = false } = opts;
  assertMigrations(migrations);
  const wrap = (native: sqlite.DatabaseSync | null, suspendReason: string | null) =>
    new CatalogDatabase({ native, dbFile, backupsDir, migrations, readonly, suspendReason });

  let db: CatalogDatabase | undefined;
  try {
    const inMemory = dbFile === MEMORY_DB;
    const file: DatabaseFileState = inMemory ? { state: "absent" } : await probeCatalogFile(opts);
    if (file.state === "unusable") {
      return wrap(null, file.reason);
    }
    if (file.state === "absent" && readonly) {
      return wrap(null, null);
    }
    if (file.state === "database") {
      if (!readonly) {
        await restrictFileModes(dbFile);
      }
      const inspected = inspectDatabase(dbFile, migrations.length, readonly);
      if (readonly || inspected.suspendReason !== null) {
        return wrap(inspected.native, inspected.suspendReason);
      }
      inspected.native.close();
    } else if (!inMemory) {
      await fs.mkdir(path.dirname(dbFile), { recursive: true });
      // Private before SQLite writes to it; "a" never truncates a file that
      // another process may have created in the meantime.
      await (await fs.open(dbFile, "a", PRIVATE_FILE_MODE)).close();
      await restrictFileModes(dbFile);
    }

    const native = connect(dbFile, { readOnly: false });
    db = wrap(native, null);
    configureWritable(native, inMemory);
    try {
      await db.runMigrations();
    } catch (error) {
      if (!(error instanceof CatalogDbError) || error.code !== "migration-failed") {
        throw error;
      }
      // Rolled back, so the previous version stays readable.
      db.enterSuspension(error.message);
    }
    if (!inMemory) {
      await restrictFileModes(dbFile);
    }
    return db;
  } catch (error) {
    db?.close();
    const translated = translateError(error);
    throw translated instanceof CatalogDbError
      ? translated
      : new CatalogDbError("open-failed", `cannot open ${dbFile}: ${messageOf(error)}`, {
          cause: error,
        });
  }
}
