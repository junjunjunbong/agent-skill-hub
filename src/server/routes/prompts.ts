import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { generatePrompt, PromptGenerationError } from "../../core/prompt-engine/generate.js";
import { promptTemplates } from "../../core/prompt-engine/templates/index.js";
import type {
  PromptHistoryEntryDto,
  PromptHistoryResponse,
  PromptPreviewResponse,
  PromptTemplatesResponse,
} from "../../shared/contracts/prompts.js";
import { promptRequestSchema } from "../../shared/schemas/prompt.js";
import type { ServerState } from "../state.js";

export function registerPromptRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/prompt-templates", async (): Promise<PromptTemplatesResponse> => ({
    templates: promptTemplates(),
  }));

  app.get("/api/v1/prompts/history", async (): Promise<PromptHistoryResponse> => ({
    entries: state.promptHistory.list(),
  }));

  app.post<{ Body: unknown }>(
    "/api/v1/prompts/preview",
    async (request, reply): Promise<PromptPreviewResponse | undefined> => {
      const parsed = promptRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        await reply.code(400).send({
          error: "invalid-prompt-request",
          message: "prompt request did not match the required schema",
          details: parsed.error.issues,
        });
        return undefined;
      }

      let generated;
      try {
        generated = generatePrompt({
          snapshot: state.scans.getCurrent(),
          request: parsed.data,
          configDir: state.context.configDir,
          platforms: state.registry.listAll(),
        });
      } catch (error) {
        if (!(error instanceof PromptGenerationError)) {
          throw error;
        }
        const status =
          error.code === "no-scan"
            ? 409
            : error.code === "unknown-variant" || error.code === "unknown-instance"
              ? 404
              : 400;
        await reply.code(status).send({ error: error.code, message: error.message });
        return undefined;
      }

      let historyEntryId: string | null = null;
      if (parsed.data.saveHistory) {
        const snapshot = state.scans.getCurrent();
        const variant = snapshot?.variants.find(
          (candidate) => candidate.id === parsed.data.targetVariantId,
        );
        historyEntryId = randomUUID();
        const entry: PromptHistoryEntryDto = {
          id: historyEntryId,
          generatedAt: new Date().toISOString(),
          generatedFromSnapshotId: generated.generatedFromSnapshotId,
          action: parsed.data.action,
          targetVariantId: parsed.data.targetVariantId,
          targetName: variant?.name ?? parsed.data.targetVariantId,
          selectedInstanceIds: generated.impacts.map((impact) => impact.instanceId),
          selectedPlatformIds: [
            ...new Set(generated.impacts.flatMap((impact) => impact.selectedPlatformIds)),
          ].sort(),
          mode: parsed.data.mode,
          agentFlavor: parsed.data.agentFlavor,
          riskLevel: generated.riskLevel,
          title: generated.title,
          affectedPathCount: generated.affectedPaths.length,
          affectedPlatformCount: generated.affectedPlatforms.length,
          warningCount: generated.warnings.length,
          userInstructionProvided: Boolean(parsed.data.userInstruction),
        };
        await state.promptHistory.add(entry);
      }

      return { generated, historyEntryId };
    },
  );
}
