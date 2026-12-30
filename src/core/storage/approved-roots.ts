import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ApprovedRootDto } from "../../shared/contracts/approved-roots.js";
import type { SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { isPathInside, normalizePathForId } from "../paths.js";
import { backupCorruptFile, createSerialQueue, withFileLock, writeFileAtomic } from "./atomic.js";

const approvedRootRecordSchema = z.strictObject({
  id: z.string().min(1),
  /** Absolute lexical path as the user approved it. */
  path: z.string().min(1),
  /** Real path at approval time (identity + display; reads re-resolve live). */
  realPath: z.string().min(1),
  addedAt: z.string().min(1),
});

const approvedRootsFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  roots: z.array(approvedRootRecordSchema).default([]),
});

export type ApprovedRootRecord = z.infer<typeof approvedRootRecordSchema>;

export type ApprovedRootsErrorCode =
  | "not-absolute"
  | "invalid-path"
  | "path-not-found"
  | "not-a-directory"
  | "root-too-broad"
  | "duplicate"
  | "overlapping-root"
  | "not-found";

export class ApprovedRootsError extends Error {
  constructor(
    readonly code: ApprovedRootsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApprovedRootsError";
  }
}

export interface ApprovedRootsLoadResult {
  recoveredFromCorruption: boolean;
}

/**
 * File content, or null when there is no file. Any other failure is thrown:
 * treating an unreadable list as empty would erase it with the next write.
 */
async function readIfPresent(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Nothing is approved by a file that cannot be understood. */
function parseRoots(raw: string): ApprovedRootRecord[] {
  try {
    return approvedRootsFileSchema.parse(JSON.parse(raw)).roots;
  } catch {
    return [];
  }
}

/**
 * Persists the extra user-approved scan/read roots (plan §13.6, Phase 6
 * §3.3) to $HOME/.agent-skill-hub/approved-roots.json. Adding a root is the
 * one deliberate act where a raw path is accepted from the user — exactly
 * like adding a project — so the path is validated hard here, and content
 * reads keep re-checking the live boundary on every request.
 *
 * Memory only ever takes over what is on disk, so a failed save can never
 * leave the running process authorizing something the file does not. Several
 * processes may share one home: every change is made under a file lock and
 * starts from the file, not from memory, so an approval revoked by another
 * process cannot be written back.
 */
export class ApprovedRootStore {
  private roots: ApprovedRootRecord[] = [];
  private readonly serialize = createSerialQueue();

  constructor(
    private readonly filePath: string,
    private readonly homeDir: string,
    private readonly os: SupportedOs,
  ) {}

  async load(): Promise<ApprovedRootsLoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      this.roots = [];
      return { recoveredFromCorruption: false };
    }
    return this.adopt(raw);
  }

  /**
   * Takes over what is on disk now, so that approvals revoked by another
   * process stop counting here too. Unlike `load()` it never moves the file: a
   * plain read holds no file lock and could move aside what someone just saved.
   * A missing or corrupted file approves nothing. One that cannot be read
   * rejects and leaves memory as it was, so callers must not go on.
   */
  refresh(): Promise<void> {
    return this.serialize(async () => {
      const raw = await readIfPresent(this.filePath);
      this.roots = raw === null ? [] : parseRoots(raw);
    });
  }

  private async adopt(raw: string): Promise<ApprovedRootsLoadResult> {
    try {
      this.roots = approvedRootsFileSchema.parse(JSON.parse(raw)).roots;
      return { recoveredFromCorruption: false };
    } catch {
      await backupCorruptFile(this.filePath);
      this.roots = [];
      return { recoveredFromCorruption: true };
    }
  }

  /** Runs one change on the latest persisted list, across processes. */
  private mutate<T>(change: () => Promise<T>): Promise<T> {
    return this.serialize(() =>
      withFileLock(`${this.filePath}.lock`, async () => {
        // Revoking writes a shorter list, it never deletes the file, so a
        // missing file says nothing and leaves memory as it is.
        const raw = await readIfPresent(this.filePath);
        if (raw !== null) {
          await this.adopt(raw);
        }
        return change();
      }),
    );
  }

  list(): ApprovedRootRecord[] {
    return [...this.roots];
  }

  async add(rawPath: string): Promise<ApprovedRootRecord> {
    const trimmed = rawPath.trim();
    if (trimmed.includes("\0")) {
      throw new ApprovedRootsError("invalid-path", "path contains a NUL byte");
    }
    if (!path.isAbsolute(trimmed)) {
      throw new ApprovedRootsError("not-absolute", "approved root must be an absolute path");
    }
    let stats;
    try {
      stats = await fs.stat(trimmed);
    } catch {
      throw new ApprovedRootsError("path-not-found", `path does not exist: ${trimmed}`);
    }
    if (!stats.isDirectory()) {
      throw new ApprovedRootsError("not-a-directory", `path is not a directory: ${trimmed}`);
    }
    let realPath = trimmed;
    try {
      realPath = await fs.realpath(trimmed);
    } catch {
      // stat succeeded; keep the lexical path as identity fallback.
    }

    // Refuse overly-broad approvals (Phase 6 §3.3): filesystem roots, the
    // home directory itself (always approved) and any ancestor of home.
    const normalizedReal = path.normalize(realPath);
    if (path.parse(normalizedReal).root === normalizedReal) {
      throw new ApprovedRootsError("root-too-broad", "a filesystem root cannot be approved");
    }
    let realHome = this.homeDir;
    try {
      realHome = await fs.realpath(this.homeDir);
    } catch {
      // Unresolvable home: compare against the lexical home below.
    }
    if (isPathInside(normalizedReal, realHome, this.os)) {
      throw new ApprovedRootsError(
        "root-too-broad",
        "the home directory and its ancestors are covered already and cannot be approved",
      );
    }

    const id = sha256Hex(normalizePathForId(realPath, this.os));
    return this.mutate(async () => {
      if (this.roots.some((root) => root.id === id)) {
        throw new ApprovedRootsError("duplicate", "this directory is already an approved root");
      }
      for (const existing of this.roots) {
        if (
          isPathInside(existing.realPath, realPath, this.os) ||
          isPathInside(realPath, existing.realPath, this.os)
        ) {
          throw new ApprovedRootsError(
            "overlapping-root",
            `overlaps the existing approved root: ${existing.path}`,
          );
        }
      }

      const record: ApprovedRootRecord = {
        id,
        path: path.normalize(trimmed),
        realPath,
        addedAt: new Date().toISOString(),
      };
      await this.commit([...this.roots, record]);
      return record;
    });
  }

  async remove(rootId: string): Promise<void> {
    await this.mutate(async () => {
      if (!this.roots.some((root) => root.id === rootId)) {
        throw new ApprovedRootsError("not-found", `unknown approved root: ${rootId}`);
      }
      await this.commit(this.roots.filter((root) => root.id !== rootId));
    });
  }

  /** Evaluates a stored record against the live filesystem for display. */
  async toDto(record: ApprovedRootRecord): Promise<ApprovedRootDto> {
    let realPath: string | null;
    let isDirectory = false;
    try {
      isDirectory = (await fs.stat(record.path)).isDirectory();
      realPath = await fs.realpath(record.path);
    } catch {
      realPath = null;
    }
    return {
      id: record.id,
      path: record.path,
      realPath,
      name: path.basename(record.path),
      addedAt: record.addedAt,
      exists: isDirectory && realPath !== null,
    };
  }

  private async commit(nextRoots: ApprovedRootRecord[]): Promise<void> {
    const payload = approvedRootsFileSchema.parse({ schemaVersion: 1, roots: nextRoots });
    await writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
    this.roots = nextRoots;
  }
}
