import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

/**
 * Durable, all-or-nothing file replacement: the full payload is written and
 * fsynced to an exclusive temp file beside the target, then renamed over it.
 * Once this resolves the new content is in place; if it rejects the previous
 * file is untouched and no temp file is left behind.
 */
export async function writeFileAtomic(
  filePath: string,
  body: string | Buffer,
  opts: { mode?: number } = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  // Opened outside the try: if the exclusive create fails, nothing is ours to clean up.
  const handle = await fs.open(tmpPath, "wx", opts.mode);
  try {
    try {
      await handle.writeFile(body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncDirectory(dir);
}

/**
 * Makes entries that were created in or renamed into a directory survive power
 * loss where the OS supports it. Every failure is ignored on purpose: the new
 * content is already visible, so rejecting here would tell callers a successful
 * write had failed.
 */
export async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  try {
    const handle = await fs.open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is unsupported on some filesystems.
  }
}

/** Moves an unparseable state file aside; null when it could not be moved. */
export async function backupCorruptFile(filePath: string): Promise<string | null> {
  const backupPath = `${filePath}.corrupt-${Date.now()}-${randomBytes(2).toString("hex")}.bak`;
  try {
    await fs.rename(filePath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}

/**
 * Runs tasks one at a time, in call order, within this process. Stores that
 * persist before updating memory need it: two overlapping mutations would
 * otherwise both start from the same state and the later one would drop the
 * earlier one's change. A failed task does not block the ones behind it.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
}

const lockRecordSchema = z.object({
  pid: z.number().int().positive(),
  createdAt: z.union([z.string(), z.number()]),
  nonce: z.string().min(1),
});

type LockRecord = z.infer<typeof lockRecordSchema>;

export class FileLockTimeoutError extends Error {
  constructor(
    readonly lockFilePath: string,
    readonly timeoutMs: number,
    /** The recorded holder, or null when the lock record was unreadable. */
    readonly holderPid: number | null,
  ) {
    super(
      `timed out after ${timeoutMs}ms waiting for lock ${lockFilePath} ` +
        `(held by ${holderPid === null ? "an unknown process" : `pid ${holderPid}`})`,
    );
    this.name = "FileLockTimeoutError";
  }
}

export interface FileLockOptions {
  /** How long to wait for a busy lock before FileLockTimeoutError. */
  timeoutMs?: number;
  retryIntervalMs?: number;
  /** Minimum lock age before a dead holder's lock may be reclaimed. */
  staleMs?: number;
}

/**
 * Runs `fn` while holding a cross-process advisory lock. Not reentrant:
 * nesting the same lock path inside `fn` waits until the timeout.
 *
 * A lock is reclaimed only when it is older than `staleMs` AND its recorded
 * PID no longer exists. Anything ambiguous (a live or reused PID, a torn
 * record without a PID) fails closed with FileLockTimeoutError instead.
 */
export async function withFileLock<T>(
  lockFilePath: string,
  fn: () => Promise<T>,
  opts: FileLockOptions = {},
): Promise<T> {
  const { timeoutMs = 10_000, retryIntervalMs = 50, staleMs = 60_000 } = opts;
  await fs.mkdir(path.dirname(lockFilePath), { recursive: true });
  const nonce = randomBytes(16).toString("hex");
  const deadline = performance.now() + timeoutMs;
  while (!(await tryAcquireLock(lockFilePath, nonce))) {
    if (await reclaimAbandonedLock(lockFilePath, staleMs)) {
      continue;
    }
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      const holder = await readLockRecord(lockFilePath);
      throw new FileLockTimeoutError(lockFilePath, timeoutMs, holder?.pid ?? null);
    }
    await sleep(Math.min(retryIntervalMs, remainingMs));
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lockFilePath, nonce);
  }
}

/** Creates `filePath` exclusively; null when someone else already has it. */
async function openExclusive(filePath: string): Promise<fs.FileHandle | null> {
  try {
    return await fs.open(filePath, "wx");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return null;
    }
    // Windows reports a file whose deletion is still pending as an access
    // error, so a lock being released looks like this for a moment.
    if (
      process.platform === "win32" &&
      (code === "EPERM" || code === "EACCES" || code === "EBUSY")
    ) {
      return null;
    }
    throw error;
  }
}

async function tryAcquireLock(lockFilePath: string, nonce: string): Promise<boolean> {
  const handle = await openExclusive(lockFilePath);
  if (handle === null) {
    return false;
  }
  const record: LockRecord = {
    pid: process.pid,
    createdAt: new Date().toISOString(),
    nonce,
  };
  try {
    try {
      await handle.writeFile(JSON.stringify(record));
      // Synced so a crash cannot leave an empty record that nobody may reclaim.
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await fs.rm(lockFilePath, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}

async function readLockRecord(lockFilePath: string): Promise<LockRecord | null> {
  try {
    return lockRecordSchema.parse(JSON.parse(await fs.readFile(lockFilePath, "utf8")));
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the process is gone; EPERM means it exists.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isAbandoned(record: LockRecord, staleMs: number): boolean {
  const ageMs = Date.now() - new Date(record.createdAt).getTime();
  return ageMs > staleMs && !isProcessAlive(record.pid);
}

/**
 * Removes a dead holder's lock; true when this call removed it.
 *
 * Two waiters can judge the same lock stale. Without coordination the slower
 * one would delete the lock the faster one had just acquired, so removal
 * happens under a short-lived guard file and only if the nonce is still the
 * one judged stale. A guard orphaned by a crash between these few syscalls is
 * never reclaimed: waiters time out rather than risk two holders, and
 * deleting `<lock>.reclaim` by hand recovers.
 */
async function reclaimAbandonedLock(lockFilePath: string, staleMs: number): Promise<boolean> {
  const seen = await readLockRecord(lockFilePath);
  if (seen === null || !isAbandoned(seen, staleMs)) {
    return false;
  }
  const guardPath = `${lockFilePath}.reclaim`;
  const guard = await openExclusive(guardPath);
  if (guard === null) {
    return false;
  }
  try {
    const current = await readLockRecord(lockFilePath);
    if (current?.nonce !== seen.nonce) {
      return false;
    }
    await fs.unlink(lockFilePath);
    return true;
  } finally {
    await guard.close();
    await fs.rm(guardPath, { force: true });
  }
}

async function releaseLock(lockFilePath: string, nonce: string): Promise<void> {
  const current = await readLockRecord(lockFilePath);
  if (current?.nonce !== nonce) {
    return;
  }
  // A failed removal must not replace the outcome of the caller's work. The
  // leftover lock becomes reclaimable once this process exits.
  await fs.rm(lockFilePath, { force: true }).catch(() => undefined);
}
