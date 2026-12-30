import os from "node:os";
import path from "node:path";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";

export interface AppContext {
  homeDir: string;
  os: SupportedOs;
  /** $HOME/.agent-skill-hub — local app state (plan §15). */
  configDir: string;
  configFile: string;
  customPlatformsFile: string;
  approvedRootsFile: string;
  snapshotsDir: string;
  promptHistoryFile: string;
  archiveDir: string;
  journalDir: string;
  locksDir: string;
  permissionsFile: string;
  catalogDbFile: string;
  catalogObjectsDir: string;
  catalogManifestsDir: string;
  catalogStagingDir: string;
  catalogBackupsDir: string;
  catalogLockFile: string;
  cacheDir: string;
  skillMdCacheFile: string;
}

export interface AppContextOptions {
  homeDir?: string | undefined;
  os?: SupportedOs | undefined;
}

/**
 * Resolves where the app reads and writes its own state. The
 * AGENT_SKILL_HUB_HOME environment variable overrides the home directory so
 * tests and demos never touch the real user home (plan §23.3).
 */
export function createAppContext(opts: AppContextOptions = {}): AppContext {
  const homeDir = opts.homeDir ?? process.env["AGENT_SKILL_HUB_HOME"] ?? os.homedir();
  const configDir = path.join(homeDir, ".agent-skill-hub");
  const cacheDir = path.join(configDir, "cache");
  return {
    homeDir,
    os: opts.os ?? toSupportedOs(process.platform),
    configDir,
    configFile: path.join(configDir, "config.json"),
    customPlatformsFile: path.join(configDir, "platforms.custom.json"),
    approvedRootsFile: path.join(configDir, "approved-roots.json"),
    snapshotsDir: path.join(configDir, "snapshots"),
    promptHistoryFile: path.join(configDir, "prompt-history.json"),
    archiveDir: path.join(configDir, "archive"),
    journalDir: path.join(configDir, "journal"),
    locksDir: path.join(configDir, "locks"),
    permissionsFile: path.join(configDir, "permissions.json"),
    catalogDbFile: path.join(configDir, "catalog.db"),
    catalogObjectsDir: path.join(configDir, "objects", "sha256"),
    catalogManifestsDir: path.join(configDir, "manifests", "v1"),
    catalogStagingDir: path.join(configDir, "staging"),
    catalogBackupsDir: path.join(configDir, "backups"),
    catalogLockFile: path.join(configDir, "locks", "catalog.lock"),
    cacheDir,
    skillMdCacheFile: path.join(cacheDir, "skill-md.json"),
  };
}
