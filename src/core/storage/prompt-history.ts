import fs from "node:fs/promises";
import { z } from "zod";
import type { PromptHistoryEntryDto } from "../../shared/contracts/prompts.js";
import {
  promptActionSchema,
  promptAgentFlavorSchema,
  promptModeSchema,
} from "../../shared/schemas/prompt.js";
import { backupCorruptFile, createSerialQueue, writeFileAtomic } from "./atomic.js";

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
  private readonly serialize = createSerialQueue();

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
      await backupCorruptFile(this.filePath);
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
    await this.serialize(async () => {
      const nextEntries = [
        valid,
        ...this.entries.filter((existing) => existing.id !== valid.id),
      ].slice(0, this.limit);
      const payload = fileSchema.parse({ schemaVersion: 1, entries: nextEntries });
      // Persist first: a failed write must not leave an entry only in memory.
      await writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
      this.entries = nextEntries;
    });
  }
}
