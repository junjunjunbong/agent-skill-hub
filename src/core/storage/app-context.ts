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
  return {
    homeDir,
    os: opts.os ?? toSupportedOs(process.platform),
    configDir,
    configFile: path.join(configDir, "config.json"),
    customPlatformsFile: path.join(configDir, "platforms.custom.json"),
  };
}
