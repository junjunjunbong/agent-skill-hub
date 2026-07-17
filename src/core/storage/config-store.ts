import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const projectRecordSchema = z.strictObject({
  id: z.string().min(1),
  path: z.string().min(1),
  addedAt: z.string().min(1),
});

const configFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  projects: z.array(projectRecordSchema).default([]),
});

export type ProjectRecord = z.infer<typeof projectRecordSchema>;
export type AppConfig = z.infer<typeof configFileSchema>;

export interface ConfigLoadResult {
  config: AppConfig;
  /** Set when a corrupted file was moved aside and defaults were restored. */
  recoveredFromCorruption: boolean;
}

export const DEFAULT_CONFIG: AppConfig = { schemaVersion: 1, projects: [] };

/**
 * Persists app configuration (currently the approved project roots,
 * plan §13.3) to $HOME/.agent-skill-hub/config.json with the same atomic
 * write + backup-then-recover handling as the custom platform store
 * (plan §15, §19).
 */
export class ConfigStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<ConfigLoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      return { config: structuredClone(DEFAULT_CONFIG), recoveredFromCorruption: false };
    }
    try {
      const parsed = configFileSchema.parse(JSON.parse(raw));
      return { config: parsed, recoveredFromCorruption: false };
    } catch {
      await this.backupCorruptFile();
      return { config: structuredClone(DEFAULT_CONFIG), recoveredFromCorruption: true };
    }
  }

  async save(config: AppConfig): Promise<void> {
    const payload = configFileSchema.parse(config);
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpPath, body, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  private async backupCorruptFile(): Promise<void> {
    try {
      await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}.bak`);
    } catch {
      // Nothing else to do: the next save overwrites the broken file anyway.
    }
  }
}
