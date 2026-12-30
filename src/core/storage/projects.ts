import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ProjectDto } from "../../shared/contracts/scans.js";
import type { SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { normalizePathForId } from "../paths.js";
import { createSerialQueue, withFileLock } from "./atomic.js";
import {
  DEFAULT_CONFIG,
  type AppConfig,
  type ConfigStore,
  type ProjectRecord,
} from "./config-store.js";

export type ProjectsErrorCode =
  "not-absolute" | "path-not-found" | "not-a-directory" | "duplicate" | "not-found";

export class ProjectsError extends Error {
  constructor(
    readonly code: ProjectsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ProjectsError";
  }
}

/**
 * What `ConfigStore` accepts. Repeated here because its `load()` moves a file it
 * cannot parse aside, which must not happen on a plain read without the lock.
 */
const persistedConfigSchema: z.ZodType<AppConfig> = z.strictObject({
  schemaVersion: z.literal(1),
  projects: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        path: z.string().min(1),
        addedAt: z.string().min(1),
      }),
    )
    .default([]),
});

/** Defaults, and with them no projects, when the content cannot be understood. */
function parseConfig(raw: string): AppConfig {
  try {
    return persistedConfigSchema.parse(JSON.parse(raw));
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

/**
 * Null when there is no such file; throws when it exists but cannot be read.
 * ConfigStore.load() reports both as an empty config, and saving on top of the
 * latter would erase every project.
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

/**
 * Manages the approved project roots (plan §13.3). Adding a project is the
 * user's explicit approval to scan that directory (plan §14.2), so the path
 * is validated against the real filesystem before it is persisted. Memory
 * only ever takes over what is on disk, so a failed save leaves the approved
 * set exactly as it was. Several processes may share one home: every change is
 * made under a file lock and starts from the file, not from memory, so a
 * project removed by another process cannot be written back.
 */
export class ProjectsManager {
  private config: AppConfig;
  private readonly serialize = createSerialQueue();

  constructor(
    private readonly store: ConfigStore,
    initial: AppConfig,
    private readonly os: SupportedOs,
  ) {
    this.config = initial;
  }

  /** Runs one change on the latest persisted config, across processes. */
  private mutate<T>(change: () => Promise<T>): Promise<T> {
    // ConfigStore keeps its path private; the lock has to sit beside that file.
    const filePath = this.store["filePath"];
    return this.serialize(() =>
      withFileLock(`${filePath}.lock`, async () => {
        // Removing a project writes a shorter list, it never deletes the file,
        // so a missing file says nothing and leaves memory as it is.
        if ((await readIfPresent(filePath)) !== null) {
          this.config = (await this.store.load()).config;
        }
        return change();
      }),
    );
  }

  /**
   * Takes over what is on disk now, so that a project removed by another
   * process stops counting here too. Never changes the file. A missing or
   * corrupted one approves nothing. One that cannot be read rejects and leaves
   * memory as it was, so callers must not go on.
   */
  refresh(): Promise<void> {
    const filePath = this.store["filePath"];
    return this.serialize(async () => {
      const raw = await readIfPresent(filePath);
      this.config = raw === null ? structuredClone(DEFAULT_CONFIG) : parseConfig(raw);
    });
  }

  list(): ProjectRecord[] {
    return [...this.config.projects];
  }

  async add(rawPath: string): Promise<ProjectRecord> {
    const trimmed = rawPath.trim();
    if (trimmed.includes("\0")) {
      // No filesystem path can contain NUL, so nothing can exist there.
      throw new ProjectsError("path-not-found", "project path contains a NUL byte");
    }
    if (!path.isAbsolute(trimmed)) {
      throw new ProjectsError("not-absolute", "project path must be absolute");
    }
    let stats;
    try {
      stats = await fs.stat(trimmed);
    } catch {
      throw new ProjectsError("path-not-found", `project path does not exist: ${trimmed}`);
    }
    if (!stats.isDirectory()) {
      throw new ProjectsError("not-a-directory", `project path is not a directory: ${trimmed}`);
    }
    let realPath = trimmed;
    try {
      realPath = await fs.realpath(trimmed);
    } catch {
      // stat succeeded; keep the lexical path as identity fallback.
    }
    const id = sha256Hex(normalizePathForId(realPath, this.os));
    return this.mutate(async () => {
      if (this.config.projects.some((project) => project.id === id)) {
        throw new ProjectsError("duplicate", "this directory is already registered as a project");
      }
      const record: ProjectRecord = {
        id,
        path: path.normalize(trimmed),
        addedAt: new Date().toISOString(),
      };
      await this.commit({ ...this.config, projects: [...this.config.projects, record] });
      return record;
    });
  }

  async remove(projectId: string): Promise<void> {
    await this.mutate(async () => {
      if (!this.config.projects.some((project) => project.id === projectId)) {
        throw new ProjectsError("not-found", `unknown project: ${projectId}`);
      }
      await this.commit({
        ...this.config,
        projects: this.config.projects.filter((project) => project.id !== projectId),
      });
    });
  }

  private async commit(nextConfig: AppConfig): Promise<void> {
    await this.store.save(nextConfig);
    this.config = nextConfig;
  }

  /** Evaluates a stored record against the live filesystem for display. */
  async toDto(record: ProjectRecord): Promise<ProjectDto> {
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
}
