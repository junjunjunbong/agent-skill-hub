import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovedRootStore, ApprovedRootsError } from "../../src/core/storage/approved-roots.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

// The store must judge real filesystem paths with the real host's path
// rules — hardcoding an OS breaks containment checks on Windows.
const HOST_OS = toSupportedOs(process.platform);

describe("ApprovedRootStore", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newStore(): Promise<{ store: ApprovedRootStore; home: TmpHome; file: string }> {
    const home = await makeTmpHome();
    homes.push(home);
    const file = path.join(home.homeDir, ".agent-skill-hub", "approved-roots.json");
    const store = new ApprovedRootStore(file, home.homeDir, HOST_OS);
    await store.load();
    return { store, home, file };
  }

  /** A sibling of the temp home: outside it, but never a real user path. */
  async function externalDir(home: TmpHome, name: string): Promise<string> {
    const dir = path.join(path.dirname(home.homeDir), `${path.basename(home.homeDir)}-${name}`);
    await fs.mkdir(dir, { recursive: true });
    homes.push({ homeDir: dir, cleanup: async () => fs.rm(dir, { recursive: true, force: true }) });
    return dir;
  }

  async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
    try {
      await promise;
      expect.fail(`expected ApprovedRootsError ${code}`);
    } catch (error) {
      expect(error).toBeInstanceOf(ApprovedRootsError);
      expect((error as ApprovedRootsError).code).toBe(code);
    }
  }

  it("approves, persists and removes a valid external directory", async () => {
    const { store, home, file } = await newStore();
    const target = await externalDir(home, "shared");
    const record = await store.add(target);
    expect(record.id).toMatch(/^[a-f0-9]{64}$/);
    expect(record.realPath).toBe(await fs.realpath(target));

    // Persisted with schema version; a fresh store over the same file sees it.
    const raw = JSON.parse(await fs.readFile(file, "utf8")) as { schemaVersion: number };
    expect(raw.schemaVersion).toBe(1);
    const reloaded = new ApprovedRootStore(file, home.homeDir, HOST_OS);
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(1);

    await reloaded.remove(record.id);
    expect(reloaded.list()).toEqual([]);
    await expectCode(reloaded.remove(record.id), "not-found");
  });

  it("rejects relative, missing, non-directory and NUL paths", async () => {
    const { store, home } = await newStore();
    await expectCode(store.add("relative/path"), "not-absolute");
    await expectCode(store.add(path.join(home.homeDir, "nope")), "path-not-found");
    const filePath = path.join(home.homeDir, "file.txt");
    await fs.writeFile(filePath, "x", "utf8");
    await expectCode(store.add(filePath), "not-a-directory");
    await expectCode(store.add("/tmp/\0evil"), "invalid-path");
  });

  it("rejects filesystem roots, the home directory and ancestors of home", async () => {
    const { store, home } = await newStore();
    await expectCode(store.add("/"), "root-too-broad");
    await expectCode(store.add(home.homeDir), "root-too-broad");
    await expectCode(store.add(path.dirname(home.homeDir)), "root-too-broad");
  });

  it("rejects duplicates and overlapping approvals in both directions", async () => {
    const { store, home } = await newStore();
    const parent = await externalDir(home, "overlap");
    const child = await makeDir(parent, "nested/skills");

    await store.add(child);
    await expectCode(store.add(child), "duplicate");
    // The parent would swallow the existing approval; a nested child is
    // already covered. Both directions are refused.
    await expectCode(store.add(parent), "overlapping-root");
    await expectCode(store.add(path.join(parent, "nested")), "overlapping-root");
  });

  it("allows directories inside home (extra scan roots) but not home itself", async () => {
    const { store, home } = await newStore();
    const inner = await makeDir(home.homeDir, "my-extra-skills");
    const record = await store.add(inner);
    expect(record.path).toBe(inner);
  });

  it("backs up a corrupted file and restores an empty list", async () => {
    const { home, file } = await newStore();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{not json", "utf8");
    const store = new ApprovedRootStore(file, home.homeDir, HOST_OS);
    const result = await store.load();
    expect(result.recoveredFromCorruption).toBe(true);
    expect(store.list()).toEqual([]);
    const backups = (await fs.readdir(path.dirname(file))).filter((name) =>
      name.startsWith("approved-roots.json.corrupt-"),
    );
    expect(backups).toHaveLength(1);
  });

  it("leaves the approved list unchanged when saving fails", async () => {
    const { store, home, file } = await newStore();
    const kept = await store.add(await externalDir(home, "kept"));
    const rejected = await externalDir(home, "rejected");

    // A regular file where the state directory belongs makes every save fail.
    const stateDir = path.dirname(file);
    await fs.rm(stateDir, { recursive: true });
    await fs.writeFile(stateDir, "in the way", "utf8");
    await expect(store.add(rejected)).rejects.toThrow();
    expect(store.list()).toEqual([kept]);
    await expect(store.remove(kept.id)).rejects.toThrow();
    expect(store.list()).toEqual([kept]);

    // Nothing was half-applied: the refused root is not a "duplicate" later.
    await fs.rm(stateDir);
    await store.add(rejected);
    expect(store.list()).toHaveLength(2);
  });

  it("keeps the overlap rule and every approval under concurrent adds", async () => {
    const { store, home, file } = await newStore();
    const parent = await externalDir(home, "parent");
    const child = await makeDir(parent, "child");
    const separate = await externalDir(home, "separate");
    const results = await Promise.allSettled([parent, child, separate].map((p) => store.add(p)));
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(store.list()).toHaveLength(2);

    const reloaded = new ApprovedRootStore(file, home.homeDir, HOST_OS);
    await reloaded.load();
    expect(reloaded.list()).toEqual(store.list());
  });

  it("reports live existence in the DTO", async () => {
    const { store, home } = await newStore();
    const target = await externalDir(home, "gone-later");
    const record = await store.add(target);
    expect((await store.toDto(record)).exists).toBe(true);
    await fs.rm(target, { recursive: true, force: true });
    const dto = await store.toDto(record);
    expect(dto.exists).toBe(false);
    expect(dto.realPath).toBeNull();
  });
});
