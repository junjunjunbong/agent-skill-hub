import { watch, type FSWatcher } from "node:fs";
import type { ScanSnapshot } from "../shared/contracts/scans.js";

export interface WatchHandle {
  close(): void;
}

export type WatchFactory = (rootPath: string, onChange: () => void) => WatchHandle;

function nodeWatchFactory(rootPath: string, onChange: () => void): FSWatcher {
  return watch(rootPath, { recursive: true }, onChange);
}

/** Existing roots only, deduplicated by real path when available. */
export function watchableRootPaths(snapshot: ScanSnapshot): string[] {
  return [
    ...new Set(
      snapshot.roots.filter((root) => root.scanned).map((root) => root.realPath ?? root.path),
    ),
  ].sort();
}

/**
 * Optional, debounced filesystem watcher used by `start --watch`.
 * A burst becomes one normal full scan, which reuses the parse/hash cache;
 * no file event is trusted as an inventory mutation by itself.
 */
export class AutoRescanController {
  private watchers: WatchHandle[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private readonly runScan: () => Promise<unknown>,
    private readonly options: {
      debounceMs?: number;
      watchFactory?: WatchFactory;
      onError?: (error: unknown) => void;
    } = {},
  ) {}

  updateSnapshot(snapshot: ScanSnapshot): void {
    if (this.closed) {
      return;
    }
    this.closeWatchers();
    const factory = this.options.watchFactory ?? nodeWatchFactory;
    for (const rootPath of watchableRootPaths(snapshot)) {
      try {
        this.watchers.push(factory(rootPath, () => this.schedule()));
      } catch (error) {
        // A root can disappear between scan and watcher setup. Report it,
        // keep every other root alive, and let a manual scan recover it.
        this.options.onError?.(error);
      }
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.closeWatchers();
  }

  private schedule(): void {
    if (this.closed) {
      return;
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runScan().catch((error: unknown) => this.options.onError?.(error));
    }, this.options.debounceMs ?? 500);
  }

  private closeWatchers(): void {
    for (const watcher of this.watchers.splice(0)) {
      watcher.close();
    }
  }
}
