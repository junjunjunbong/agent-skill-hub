import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ApprovedRootDto } from "../../shared/contracts/approved-roots.js";
import type { SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { isPathInside, normalizePathForId } from "../paths.js";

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
 * Persists the extra user-approved scan/read roots (plan §13.6, Phase 6
 * §3.3) to $HOME/.agent-skill-hub/approved-roots.json. Adding a root is the
 * one deliberate act where a raw path is accepted from the user — exactly
 * like adding a project — so the path is validated hard here, and content
 * reads keep re-checking the live boundary on every request.
 */
export class ApprovedRootStore {
  private roots: ApprovedRootRecord[] = [];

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
    try {
      this.roots = approvedRootsFileSchema.parse(JSON.parse(raw)).roots;
      return { recoveredFromCorruption: false };
    } catch {
      try {
        await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}.bak`);
      } catch {
        // The next save overwrites the broken file anyway.
      }
      this.roots = [];
      return { recoveredFromCorruption: true };
    }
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
    this.roots = [...this.roots, record];
    await this.save();
    return record;
  }

  async remove(rootId: string): Promise<void> {
    if (!this.roots.some((root) => root.id === rootId)) {
      throw new ApprovedRootsError("not-found", `unknown approved root: ${rootId}`);
    }
    this.roots = this.roots.filter((root) => root.id !== rootId);
    await this.save();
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

  private async save(): Promise<void> {
    const payload = approvedRootsFileSchema.parse({ schemaVersion: 1, roots: this.roots });
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpPath, body, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }
}
