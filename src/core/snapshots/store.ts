import fs from "node:fs/promises";
import path from "node:path";
import type { ScanSnapshot } from "../../shared/contracts/scans.js";

/** Snapshots kept in history/ beyond current.json (plan §15.1). */
export const DEFAULT_HISTORY_LIMIT = 20;

/** Scan ids are timestamp + entropy, e.g. 20260717T031500123Z-3fa9c2. */
const SCAN_ID_PATTERN = /^\d{8}T\d{9}Z-[a-f0-9]{6}$/;

export function isValidScanId(scanId: string): boolean {
  return SCAN_ID_PATTERN.test(scanId);
}

function looksLikeSnapshot(value: unknown): value is ScanSnapshot {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const snapshot = value as Partial<ScanSnapshot>;
  return (
    snapshot.schemaVersion === 1 &&
    typeof snapshot.scanId === "string" &&
    isValidScanId(snapshot.scanId) &&
    typeof snapshot.generatedAt === "string" &&
    Array.isArray(snapshot.roots) &&
    Array.isArray(snapshot.groups) &&
    Array.isArray(snapshot.variants) &&
    Array.isArray(snapshot.instances) &&
    Array.isArray(snapshot.observations) &&
    Array.isArray(snapshot.projects) &&
    typeof snapshot.trees === "object" &&
    snapshot.trees !== null &&
    typeof snapshot.stats === "object" &&
    snapshot.stats !== null
  );
}

/**
 * Persists scan snapshots under <configDir>/snapshots (plan §15): one
 * current.json plus a bounded history/. Writes are atomic (tmp + rename) and
 * a corrupted current snapshot is backed up and reported as absent instead
 * of crashing the app (plan §19 reliability).
 */
export class SnapshotStore {
  private readonly currentFile: string;
  private readonly historyDir: string;

  constructor(
    snapshotsDir: string,
    private readonly historyLimit = DEFAULT_HISTORY_LIMIT,
  ) {
    this.currentFile = path.join(snapshotsDir, "current.json");
    this.historyDir = path.join(snapshotsDir, "history");
  }

  async save(snapshot: ScanSnapshot): Promise<void> {
    if (!isValidScanId(snapshot.scanId)) {
      throw new Error(`invalid scan id: ${snapshot.scanId}`);
    }
    const body = JSON.stringify(snapshot);
    await fs.mkdir(this.historyDir, { recursive: true });
    // Publish history first so current.json can never point at a snapshot
    // that is unavailable to the History/Diff API after an interrupted save.
    await this.writeAtomic(path.join(this.historyDir, `${snapshot.scanId}.json`), body);
    await this.writeAtomic(this.currentFile, body);
    await this.prune();
  }

  async loadCurrent(): Promise<ScanSnapshot | null> {
    let raw: string;
    try {
      raw = await fs.readFile(this.currentFile, "utf8");
    } catch {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (looksLikeSnapshot(parsed)) {
        return parsed;
      }
    } catch {
      // fall through to corruption handling
    }
    await this.backupCorrupt();
    return null;
  }

  /** Loads one snapshot from history. The id is validated before any path use. */
  async loadById(scanId: string): Promise<ScanSnapshot | null> {
    if (!isValidScanId(scanId)) {
      return null;
    }
    let raw: string;
    try {
      raw = await fs.readFile(path.join(this.historyDir, `${scanId}.json`), "utf8");
    } catch {
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return looksLikeSnapshot(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Scan ids present in history, newest first (ids sort by timestamp). */
  async listHistory(): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.historyDir);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((scanId) => isValidScanId(scanId))
      .sort()
      .reverse();
  }

  private async prune(): Promise<void> {
    const history = await this.listHistory();
    for (const scanId of history.slice(this.historyLimit)) {
      try {
        await fs.rm(path.join(this.historyDir, `${scanId}.json`));
      } catch {
        // Pruning is best-effort; a leftover file is retried next save.
      }
    }
  }

  private async writeAtomic(filePath: string, body: string): Promise<void> {
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpPath, body, "utf8");
    await fs.rename(tmpPath, filePath);
  }

  private async backupCorrupt(): Promise<void> {
    try {
      await fs.rename(this.currentFile, `${this.currentFile}.corrupt-${Date.now()}.bak`);
    } catch {
      // Nothing else to do; the next save overwrites the broken file.
    }
  }
}
