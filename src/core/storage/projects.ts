import fs from "node:fs/promises";
import path from "node:path";
import type { ProjectDto } from "../../shared/contracts/scans.js";
import type { SupportedOs } from "../../shared/os.js";
import { sha256Hex } from "../ids.js";
import { normalizePathForId } from "../paths.js";
import { createSerialQueue } from "./atomic.js";
import type { AppConfig, ConfigStore, ProjectRecord } from "./config-store.js";

export type ProjectsErrorCode = "not-absolute" | "path-not-found" | "not-a-directory" | "duplicate" | "not-found";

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
 * Manages the approved project roots (plan §13.3). Adding a project is the
 * user's explicit approval to scan that directory (plan §14.2), so the path
 * is validated against the real filesystem before it is persisted. Memory
 * changes only after the new config is on disk, so a failed save leaves the
 * approved set exactly as it was.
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
    return this.serialize(async () => {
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
    await this.serialize(async () => {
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
