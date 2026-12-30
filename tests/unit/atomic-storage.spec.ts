import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  backupCorruptFile,
  createSerialQueue,
  FileLockTimeoutError,
  withFileLock,
  writeFileAtomic,
} from "../../src/core/storage/atomic.js";
import { ConfigStore, DEFAULT_CONFIG } from "../../src/core/storage/config-store.js";
import { ProjectsManager } from "../../src/core/storage/projects.js";
import { PromptHistoryStore } from "../../src/core/storage/prompt-history.js";
import type { PromptHistoryEntryDto } from "../../src/shared/contracts/prompts.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);
const isPosix = process.platform !== "win32";
const execFileAsync = promisify(execFile);

const homes: TmpHome[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

async function newDir(): Promise<string> {
  const home = await makeTmpHome();
  homes.push(home);
  return home.homeDir;
}

/** Replaces a state directory with a file, so every write below it fails. */
async function blockDirectory(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
  await fs.writeFile(dir, "in the way", "utf8");
}

describe("writeFileAtomic", () => {
  it("creates parent directories, replaces content and leaves no temp files", async () => {
    const dir = path.join(await newDir(), "nested", "state");
    const file = path.join(dir, "data.json");
    await writeFileAtomic(file, "first");
    await writeFileAtomic(file, Buffer.from("second"));
    expect(await fs.readFile(file, "utf8")).toBe("second");
    expect(await fs.readdir(dir)).toEqual(["data.json"]);
  });

  it("cleans up its temp file and keeps the target when the rename fails", async () => {
    const dir = await newDir();
    // A non-empty directory at the target path makes rename fail for real.
    const target = await makeDir(dir, "occupied");
    await fs.writeFile(path.join(target, "keep.txt"), "keep", "utf8");
    await expect(writeFileAtomic(target, "payload")).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(["occupied"]);
    expect(await fs.readdir(target)).toEqual(["keep.txt"]);
  });

  it("never publishes a mixed or partial file under concurrent writers", async () => {
    const dir = await newDir();
    const file = path.join(dir, "data.txt");
    const bodies = Array.from({ length: 10 }, (_, index) => String(index).repeat(50_000));
    if (isPosix) {
      await Promise.all(bodies.map((body) => writeFileAtomic(file, body)));
    } else {
      // Windows may refuse overlapping renames onto one target; losing a
      // write is reported to the caller, a torn file would not be.
      await Promise.allSettled(bodies.map((body) => writeFileAtomic(file, body)));
    }
    expect(bodies).toContain(await fs.readFile(file, "utf8"));
    expect(await fs.readdir(dir)).toEqual(["data.txt"]);
  });

  it.skipIf(!isPosix)("applies the requested file mode", async () => {
    const file = path.join(await newDir(), "secret.json");
    await writeFileAtomic(file, "{}", { mode: 0o600 });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe("backupCorruptFile", () => {
  it("moves the file aside and returns null when there is nothing to move", async () => {
    const file = path.join(await newDir(), "state.json");
    await fs.writeFile(file, "{broken", "utf8");
    const backup = await backupCorruptFile(file);
    expect(backup).toMatch(/state\.json\.corrupt-\d+-[a-f0-9]{4}\.bak$/);
    expect(await fs.readFile(backup ?? "", "utf8")).toBe("{broken");
    expect(await backupCorruptFile(file)).toBeNull();
  });
});

describe("createSerialQueue", () => {
  it("keeps running queued tasks after one fails", async () => {
    const serialize = createSerialQueue();
    const failed = serialize(() => Promise.reject(new Error("boom")));
    const next = serialize(() => Promise.resolve("ran"));
    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ran");
  });
});

describe("withFileLock", () => {
  const LONG_AGO = new Date(Date.now() - 10 * 60_000).toISOString();

  /** The PID of a process that has already exited. */
  function deadPid(): number {
    return spawnSync(process.execPath, ["-e", ""]).pid;
  }

  async function plantLock(record: unknown): Promise<string> {
    const lock = path.join(await newDir(), "op.lock");
    await fs.writeFile(lock, JSON.stringify(record), "utf8");
    return lock;
  }

  /** Runs many callers at once and reports how many ever overlapped. */
  async function maxOverlap(lock: string, callers: number): Promise<number> {
    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: callers }, () =>
        withFileLock(
          lock,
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
    return max;
  }

  it("serializes concurrent callers and removes the lock afterwards", async () => {
    const dir = await newDir();
    const lock = path.join(dir, "locks", "op.lock");
    expect(await maxOverlap(lock, 8)).toBe(1);
    expect(await fs.readdir(path.dirname(lock))).toEqual([]);
  });

  it("serializes separate processes", async () => {
    const dir = await newDir();
    const counter = path.join(dir, "counter");
    await fs.writeFile(counter, "0", "utf8");
    const moduleUrl = pathToFileURL(path.resolve("src/core/storage/atomic.ts")).href;
    // An unprotected read-pause-write loses increments as soon as two overlap.
    const script = `
      import fs from "node:fs/promises";
      import { withFileLock } from ${JSON.stringify(moduleUrl)};
      const [lock, counter] = process.argv.slice(-2);
      for (let i = 0; i < 10; i += 1) {
        await withFileLock(lock, async () => {
          const value = Number(await fs.readFile(counter, "utf8"));
          await new Promise((resolve) => setTimeout(resolve, 2));
          await fs.writeFile(counter, String(value + 1));
        }, { retryIntervalMs: 3 });
      }`;
    const args = ["--import", "tsx", "--input-type=module", "-e", script, "--"];
    await Promise.all(
      [1, 2, 3].map(() =>
        execFileAsync(process.execPath, [...args, path.join(dir, "op.lock"), counter]),
      ),
    );
    expect(await fs.readFile(counter, "utf8")).toBe("30");
  }, 30_000);

  it("returns the callback result and releases the lock when it throws", async () => {
    const lock = path.join(await newDir(), "op.lock");
    await expect(withFileLock(lock, async () => 42)).resolves.toBe(42);
    await expect(
      withFileLock(lock, async () => Promise.reject(new Error("work failed"))),
    ).rejects.toThrow("work failed");
    await expect(fs.stat(lock)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects with FileLockTimeoutError while the lock stays busy", async () => {
    const lock = path.join(await newDir(), "op.lock");
    await withFileLock(lock, async () => {
      const waiting = withFileLock(lock, async () => "never", {
        timeoutMs: 40,
        retryIntervalMs: 5,
      });
      await expect(waiting).rejects.toBeInstanceOf(FileLockTimeoutError);
      await expect(waiting).rejects.toMatchObject({ holderPid: process.pid, timeoutMs: 40 });
    });
  });

  it("recovers an old lock whose process is dead", async () => {
    const lock = await plantLock({ pid: deadPid(), createdAt: LONG_AGO, nonce: "crashed" });
    await expect(withFileLock(lock, async () => "ran")).resolves.toBe("ran");
    expect(await fs.readdir(path.dirname(lock))).toEqual([]);
  });

  it("lets only one waiter at a time through when many recover the same lock", async () => {
    const lock = await plantLock({ pid: deadPid(), createdAt: LONG_AGO, nonce: "crashed" });
    expect(await maxOverlap(lock, 12)).toBe(1);
  });

  it("spares a lock acquired after the dead one was judged stale", async () => {
    const lock = await plantLock({ pid: deadPid(), createdAt: LONG_AGO, nonce: "crashed" });
    const live = JSON.stringify({ pid: process.pid, createdAt: LONG_AGO, nonce: "live" });
    // Another process finishes recovery and takes the lock just before this
    // waiter gets to delete what it still believes is the dead one.
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (String(args[0]).endsWith(".reclaim")) {
        await fs.writeFile(lock, live, "utf8");
      }
      return realOpen(...args);
    });
    await expect(
      withFileLock(lock, async () => "stolen", { timeoutMs: 30, retryIntervalMs: 5 }),
    ).rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(await fs.readFile(lock, "utf8")).toBe(live);
  });

  it("never takes a lock that might still be held", async () => {
    const cases = {
      "live process, however old": { pid: process.pid, createdAt: LONG_AGO, nonce: "live" },
      "dead process, but recent": {
        pid: deadPid(),
        createdAt: new Date().toISOString(),
        nonce: "recent",
      },
      "record without a PID": { createdAt: LONG_AGO, nonce: "torn" },
    };
    for (const [label, record] of Object.entries(cases)) {
      const lock = await plantLock(record);
      await expect(
        withFileLock(lock, async () => "stolen", { timeoutMs: 30, retryIntervalMs: 5 }),
        label,
      ).rejects.toBeInstanceOf(FileLockTimeoutError);
      expect(JSON.parse(await fs.readFile(lock, "utf8")), label).toEqual(record);
    }
  });

  it("does not delete a lock that no longer carries its nonce", async () => {
    const lock = path.join(await newDir(), "op.lock");
    const foreign = JSON.stringify({ pid: process.pid, createdAt: LONG_AGO, nonce: "other" });
    await withFileLock(lock, async () => fs.writeFile(lock, foreign, "utf8"));
    expect(await fs.readFile(lock, "utf8")).toBe(foreign);
  });
});

describe("stores persist before changing memory", () => {
  function entry(id: string): PromptHistoryEntryDto {
    return {
      id,
      generatedAt: "2026-07-17T12:00:00.000Z",
      generatedFromSnapshotId: "20260717T120000000Z-abcdef",
      action: "inspect",
      targetVariantId: "variant",
      targetName: "Skill",
      selectedInstanceIds: ["instance"],
      selectedPlatformIds: ["codex"],
      mode: "safe",
      agentFlavor: "generic",
      riskLevel: "low",
      title: "Inspect Skill",
      affectedPathCount: 1,
      affectedPlatformCount: 1,
      warningCount: 0,
      userInstructionProvided: false,
    };
  }

  it("keeps the project list unchanged when saving fails", async () => {
    const homeDir = await newDir();
    const stateDir = path.join(homeDir, "state");
    const store = new ConfigStore(path.join(stateDir, "config.json"));
    const manager = new ProjectsManager(store, structuredClone(DEFAULT_CONFIG), HOST_OS);
    const kept = await manager.add(await makeDir(homeDir, "kept"));
    const other = await makeDir(homeDir, "other");

    await blockDirectory(stateDir);
    await expect(manager.add(other)).rejects.toThrow();
    expect(manager.list()).toEqual([kept]);
    await expect(manager.remove(kept.id)).rejects.toThrow();
    expect(manager.list()).toEqual([kept]);

    // The failure is not sticky: the same change succeeds once writable.
    await fs.rm(stateDir);
    await manager.add(other);
    expect((await store.load()).config.projects).toHaveLength(2);
  });

  it("keeps every concurrently added project, in memory and on disk", async () => {
    const homeDir = await newDir();
    const store = new ConfigStore(path.join(homeDir, "state", "config.json"));
    const manager = new ProjectsManager(store, structuredClone(DEFAULT_CONFIG), HOST_OS);
    const dirs = await Promise.all(["a", "b", "c", "d"].map((name) => makeDir(homeDir, name)));
    await Promise.all(dirs.map((dir) => manager.add(dir)));
    expect(
      manager
        .list()
        .map((project) => project.path)
        .sort(),
    ).toEqual([...dirs].sort());
    expect((await store.load()).config.projects).toEqual(manager.list());
  });

  it("rejects NUL bytes in project paths", async () => {
    const homeDir = await newDir();
    const store = new ConfigStore(path.join(homeDir, "config.json"));
    const manager = new ProjectsManager(store, structuredClone(DEFAULT_CONFIG), HOST_OS);
    await expect(manager.add(`${homeDir}\0evil`)).rejects.toMatchObject({
      code: "path-not-found",
      message: expect.stringContaining("NUL"),
    });
  });

  it("keeps prompt history unchanged when saving fails", async () => {
    const stateDir = path.join(await newDir(), "state");
    const store = new PromptHistoryStore(path.join(stateDir, "prompt-history.json"));
    await store.init();
    await store.add(entry("kept"));
    await blockDirectory(stateDir);
    await expect(store.add(entry("lost"))).rejects.toThrow();
    expect(store.list().map((item) => item.id)).toEqual(["kept"]);
  });
});
