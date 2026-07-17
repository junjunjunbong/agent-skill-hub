import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newScanId } from "../../src/core/scanner/scan.js";
import { isValidScanId, SnapshotStore } from "../../src/core/snapshots/store.js";
import type { ScanSnapshot } from "../../src/shared/contracts/scans.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

function minimalSnapshot(scanId: string): ScanSnapshot {
  return {
    schemaVersion: 1,
    scanId,
    generatedAt: "2026-07-17T00:00:00.000Z",
    os: "darwin",
    homeDir: "/tmp/home",
    projects: [],
    roots: [],
    groups: [],
    variants: [],
    instances: [],
    observations: [],
    trees: {},
    stats: {
      startedAt: "2026-07-17T00:00:00.000Z",
      durationMs: 1,
      rootsResolved: 0,
      rootsScanned: 0,
      groupCount: 0,
      variantCount: 0,
      instanceCount: 0,
      observationCount: 0,
      issueCount: 0,
      hashCacheHits: 0,
      hashCacheMisses: 0,
    },
  };
}

describe("scan ids", () => {
  it("generates ids that pass validation and sort by time", () => {
    const earlier = newScanId(new Date("2026-07-17T01:02:03.456Z"));
    const later = newScanId(new Date("2026-07-17T02:03:04.567Z"));
    expect(isValidScanId(earlier)).toBe(true);
    expect(isValidScanId(later)).toBe(true);
    expect(earlier < later).toBe(true);
  });

  it("rejects traversal-shaped ids", () => {
    expect(isValidScanId("../../etc/passwd")).toBe(false);
    expect(isValidScanId("current")).toBe(false);
    expect(isValidScanId("")).toBe(false);
  });
});

describe("SnapshotStore", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newStore(limit?: number): Promise<{ store: SnapshotStore; dir: string }> {
    const home = await makeTmpHome();
    homes.push(home);
    const dir = path.join(home.homeDir, ".agent-skill-hub", "snapshots");
    return { store: limit === undefined ? new SnapshotStore(dir) : new SnapshotStore(dir, limit), dir };
  }

  it("round-trips the current snapshot and history entries", async () => {
    const { store } = await newStore();
    const snapshot = minimalSnapshot(newScanId(new Date("2026-07-17T01:00:00.000Z")));
    await store.save(snapshot);

    expect(await store.loadCurrent()).toEqual(snapshot);
    expect(await store.loadById(snapshot.scanId)).toEqual(snapshot);
    expect(await store.listHistory()).toEqual([snapshot.scanId]);
  });

  it("prunes history to the configured limit, newest kept", async () => {
    const { store } = await newStore(3);
    const ids: string[] = [];
    for (let hour = 1; hour <= 5; hour += 1) {
      const id = newScanId(new Date(`2026-07-17T0${hour}:00:00.000Z`));
      ids.push(id);
      await store.save(minimalSnapshot(id));
    }
    const history = await store.listHistory();
    expect(history).toEqual([...ids].slice(-3).reverse());
  });

  it("refuses invalid scan ids on load", async () => {
    const { store } = await newStore();
    expect(await store.loadById("../escape")).toBeNull();
  });

  it("backs up a corrupt current.json and reports no snapshot", async () => {
    const { store, dir } = await newStore();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "current.json"), "{ nope", "utf8");

    expect(await store.loadCurrent()).toBeNull();
    const files = await fs.readdir(dir);
    expect(files.some((name) => name.includes(".corrupt-"))).toBe(true);
  });
});
