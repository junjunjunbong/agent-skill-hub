import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutoRescanController,
  watchableRootPaths,
  type WatchHandle,
} from "../../src/server/auto-rescan.js";
import type { ScanSnapshot, SnapshotRootDto } from "../../src/shared/contracts/scans.js";

function root(overrides: Partial<SnapshotRootDto>): SnapshotRootDto {
  return {
    rootId: "root",
    path: "/skills",
    realPath: "/real/skills",
    scope: "global",
    projectId: null,
    platformIds: ["platform"],
    status: "exists-with-skills",
    scanned: true,
    instanceCount: 1,
    sourceLabel: null,
    issues: [],
    ...overrides,
  };
}

function snapshot(roots: SnapshotRootDto[]): ScanSnapshot {
  return {
    schemaVersion: 1,
    scanId: "20260717T000000000Z-abcdef",
    generatedAt: "2026-07-17T00:00:00.000Z",
    os: "darwin",
    homeDir: "/tmp/home",
    projects: [],
    roots,
    groups: [],
    variants: [],
    instances: [],
    observations: [],
    trees: {},
    stats: {
      startedAt: "2026-07-17T00:00:00.000Z",
      durationMs: 1,
      rootsResolved: roots.length,
      rootsScanned: roots.filter((entry) => entry.scanned).length,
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

describe("automatic rescan watcher", () => {
  afterEach(() => vi.useRealTimers());

  it("deduplicates scanned roots by real path and ignores unscanned roots", () => {
    expect(
      watchableRootPaths(
        snapshot([
          root({ rootId: "a", path: "/alias-a", realPath: "/real/shared" }),
          root({ rootId: "b", path: "/alias-b", realPath: "/real/shared" }),
          root({ rootId: "c", path: "/not-scanned", realPath: null, scanned: false }),
          root({ rootId: "d", path: "/project", realPath: null }),
        ]),
      ),
    ).toEqual(["/project", "/real/shared"]);
  });

  it("debounces a burst into one scan and closes replaced watchers", async () => {
    vi.useFakeTimers();
    const listeners: Array<() => void> = [];
    const handles: Array<WatchHandle & { closed: boolean }> = [];
    const runScan = vi.fn(async () => undefined);
    const controller = new AutoRescanController(runScan, {
      debounceMs: 50,
      watchFactory: (_path, onChange) => {
        listeners.push(onChange);
        const handle = {
          closed: false,
          close() {
            this.closed = true;
          },
        };
        handles.push(handle);
        return handle;
      },
    });

    controller.updateSnapshot(snapshot([root({})]));
    listeners[0]?.();
    listeners[0]?.();
    await vi.advanceTimersByTimeAsync(49);
    expect(runScan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runScan).toHaveBeenCalledTimes(1);

    controller.updateSnapshot(snapshot([root({ path: "/new", realPath: "/new" })]));
    expect(handles[0]?.closed).toBe(true);
    controller.close();
    expect(handles[1]?.closed).toBe(true);
  });

  it("keeps other roots alive when one watcher cannot be created", () => {
    const onError = vi.fn();
    const close = vi.fn();
    const controller = new AutoRescanController(async () => undefined, {
      onError,
      watchFactory: (rootPath) => {
        if (rootPath === "/bad") {
          throw new Error("gone");
        }
        return { close };
      },
    });
    controller.updateSnapshot(
      snapshot([
        root({ rootId: "bad", path: "/bad", realPath: "/bad" }),
        root({ rootId: "good", path: "/good", realPath: "/good" }),
      ]),
    );
    expect(onError).toHaveBeenCalledOnce();
    controller.close();
    expect(close).toHaveBeenCalledOnce();
  });
});
