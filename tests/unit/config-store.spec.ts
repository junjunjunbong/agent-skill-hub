import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/core/storage/config-store.js";
import { ProjectsError, ProjectsManager } from "../../src/core/storage/projects.js";
import { toSupportedOs } from "../../src/shared/os.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const HOST_OS = toSupportedOs(process.platform);

describe("ConfigStore", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newStore(): Promise<{ store: ConfigStore; filePath: string; homeDir: string }> {
    const home = await makeTmpHome();
    homes.push(home);
    const filePath = path.join(home.homeDir, ".agent-skill-hub", "config.json");
    return { store: new ConfigStore(filePath), filePath, homeDir: home.homeDir };
  }

  it("returns defaults when no file exists", async () => {
    const { store } = await newStore();
    const loaded = await store.load();
    expect(loaded.config.projects).toEqual([]);
    expect(loaded.recoveredFromCorruption).toBe(false);
  });

  it("round-trips saved projects", async () => {
    const { store } = await newStore();
    await store.save({
      schemaVersion: 1,
      projects: [{ id: "p1", path: "/tmp/proj", addedAt: "2026-07-17T00:00:00.000Z" }],
    });
    const loaded = await store.load();
    expect(loaded.config.projects).toHaveLength(1);
    expect(loaded.config.projects[0]?.id).toBe("p1");
  });

  it("backs up a corrupted file and recovers defaults", async () => {
    const { store, filePath } = await newStore();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "%%% not json", "utf8");

    const loaded = await store.load();
    expect(loaded.config.projects).toEqual([]);
    expect(loaded.recoveredFromCorruption).toBe(true);
    const siblings = await fs.readdir(path.dirname(filePath));
    expect(siblings.some((name) => name.includes(".corrupt-"))).toBe(true);
  });
});

describe("ProjectsManager", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newManager(): Promise<{ manager: ProjectsManager; homeDir: string }> {
    const home = await makeTmpHome();
    homes.push(home);
    const store = new ConfigStore(path.join(home.homeDir, ".agent-skill-hub", "config.json"));
    const loaded = await store.load();
    return { manager: new ProjectsManager(store, loaded.config, HOST_OS), homeDir: home.homeDir };
  }

  it("adds an existing directory and persists it", async () => {
    const { manager, homeDir } = await newManager();
    const projectDir = await makeDir(homeDir, "work/my-project");
    const record = await manager.add(projectDir);
    expect(record.id).toMatch(/^[a-f0-9]{64}$/);
    expect(manager.list()).toHaveLength(1);

    const dto = await manager.toDto(record);
    expect(dto.exists).toBe(true);
    expect(dto.name).toBe("my-project");
  });

  it("rejects relative, missing and non-directory paths", async () => {
    const { manager, homeDir } = await newManager();
    await expect(manager.add("relative/path")).rejects.toMatchObject({ code: "not-absolute" });
    await expect(manager.add(path.join(homeDir, "nope"))).rejects.toMatchObject({
      code: "path-not-found",
    });
    const filePath = path.join(homeDir, "a-file.txt");
    await fs.writeFile(filePath, "x", "utf8");
    await expect(manager.add(filePath)).rejects.toMatchObject({ code: "not-a-directory" });
  });

  it("rejects duplicates by real path (symlink alias included)", async () => {
    const { manager, homeDir } = await newManager();
    const projectDir = await makeDir(homeDir, "work/dup-project");
    await manager.add(projectDir);
    await expect(manager.add(projectDir)).rejects.toMatchObject({ code: "duplicate" });

    if (process.platform !== "win32") {
      const alias = path.join(homeDir, "work", "alias");
      await fs.symlink(projectDir, alias);
      await expect(manager.add(alias)).rejects.toMatchObject({ code: "duplicate" });
    }
  });

  it("removes projects and errors on unknown ids", async () => {
    const { manager, homeDir } = await newManager();
    const record = await manager.add(await makeDir(homeDir, "work/gone-project"));
    await manager.remove(record.id);
    expect(manager.list()).toHaveLength(0);
    await expect(manager.remove(record.id)).rejects.toBeInstanceOf(ProjectsError);
  });
});
