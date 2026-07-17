import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { PromptHistoryEntryDto } from "../../shared/contracts/prompts.js";
import {
  promptActionSchema,
  promptAgentFlavorSchema,
  promptModeSchema,
} from "../../shared/schemas/prompt.js";

export const DEFAULT_PROMPT_HISTORY_LIMIT = 50;

const entrySchema = z.strictObject({
  id: z.string().min(1),
  generatedAt: z.string().min(1),
  generatedFromSnapshotId: z.string().min(1),
  action: promptActionSchema,
  targetVariantId: z.string().min(1),
  targetName: z.string().min(1),
  selectedInstanceIds: z.array(z.string().min(1)),
  selectedPlatformIds: z.array(z.string().min(1)),
  mode: promptModeSchema,
  agentFlavor: promptAgentFlavorSchema,
  riskLevel: z.enum(["low", "medium", "high"]),
  title: z.string().min(1),
  affectedPathCount: z.number().int().nonnegative(),
  affectedPlatformCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  userInstructionProvided: z.boolean(),
});

const fileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  entries: z.array(entrySchema),
});

/**
 * Optional prompt history from plan section 15.1. Only metadata matching the
 * explicit schema can be persisted; prompt text and user instructions have no
 * fields and therefore cannot accidentally enter this file.
 */
export class PromptHistoryStore {
  private entries: PromptHistoryEntryDto[] = [];

  constructor(
    private readonly filePath: string,
    private readonly limit = DEFAULT_PROMPT_HISTORY_LIMIT,
  ) {}

  async init(): Promise<{ recoveredFromCorruption: boolean }> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      return { recoveredFromCorruption: false };
    }
    try {
      const parsed = fileSchema.parse(JSON.parse(raw));
      this.entries = parsed.entries.slice(0, this.limit);
      return { recoveredFromCorruption: false };
    } catch {
      await this.backupCorruptFile();
      this.entries = [];
      return { recoveredFromCorruption: true };
    }
  }

  list(): PromptHistoryEntryDto[] {
    return this.entries.map((entry) => ({
      ...entry,
      selectedInstanceIds: [...entry.selectedInstanceIds],
      selectedPlatformIds: [...entry.selectedPlatformIds],
    }));
  }

  async add(entry: PromptHistoryEntryDto): Promise<void> {
    const valid = entrySchema.parse(entry);
    this.entries = [valid, ...this.entries.filter((existing) => existing.id !== valid.id)].slice(
      0,
      this.limit,
    );
    await this.save();
  }

  private async save(): Promise<void> {
    const body = `${JSON.stringify(fileSchema.parse({ schemaVersion: 1, entries: this.entries }), null, 2)}\n`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(tmpPath, body, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }

  private async backupCorruptFile(): Promise<void> {
    try {
      await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}.bak`);
    } catch {
      // The next optional history write creates a valid file.
    }
  }
}
