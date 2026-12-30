import fs from "node:fs/promises";
import { z } from "zod";
import {
  platformDefinitionSchema,
  type PlatformDefinition,
} from "../../shared/schemas/platform.js";
import { backupCorruptFile, writeFileAtomic } from "./atomic.js";

const fileSchema = z.object({
  schemaVersion: z.literal(1),
  platforms: z.array(platformDefinitionSchema),
});

export interface CustomPlatformLoadResult {
  platforms: PlatformDefinition[];
  /** Set when a corrupted file was moved aside and defaults were restored. */
  recoveredFromCorruption: boolean;
}

/**
 * Persists user-defined platforms to $HOME/.agent-skill-hub/platforms.custom.json.
 * Writes are atomic (tmp file + rename) and a corrupted file is backed up and
 * replaced with defaults instead of crashing the app (plan §19 reliability).
 */
export class CustomPlatformStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<CustomPlatformLoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      return { platforms: [], recoveredFromCorruption: false };
    }

    try {
      const parsed = fileSchema.parse(JSON.parse(raw));
      const platforms = parsed.platforms.filter((p) => p.category === "custom");
      return { platforms, recoveredFromCorruption: false };
    } catch {
      await backupCorruptFile(this.filePath);
      return { platforms: [], recoveredFromCorruption: true };
    }
  }

  async save(platforms: readonly PlatformDefinition[]): Promise<void> {
    const payload = fileSchema.parse({ schemaVersion: 1, platforms: [...platforms] });
    await writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
  }
}
