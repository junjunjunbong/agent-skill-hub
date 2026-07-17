import fs from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../../src/server/app.js";
import { createAppContext } from "../../src/core/storage/app-context.js";
import type {
  PromptHistoryResponse,
  PromptPreviewResponse,
  PromptTemplatesResponse,
} from "../../src/shared/contracts/prompts.js";
import type { InstancesResponse, SkillVariantsResponse } from "../../src/shared/contracts/scans.js";
import { authedInject } from "../helpers/session.js";
import { installFixture } from "../helpers/skill-fixtures.js";
import { makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

describe("Prompt Center API", () => {
  const homes: TmpHome[] = [];
  const servers: FastifyInstance[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const home of homes.splice(0)) await home.cleanup();
  });

  async function setup() {
    const home = await makeTmpHome();
    homes.push(home);
    await installFixture(home.homeDir, ".agents/skills", "valid-skill");
    const context = createAppContext({ homeDir: home.homeDir });
    const app = await buildServer({ context });
    servers.push(app);
    const inject = await authedInject(app);
    await inject({ method: "POST", url: "/api/v1/scans", payload: {} });
    const variants = (await (
      await inject({ method: "GET", url: "/api/v1/skill-variants" })
    ).json()) as SkillVariantsResponse;
    const instances = (await (
      await inject({ method: "GET", url: "/api/v1/instances" })
    ).json()) as InstancesResponse;
    return { inject, context, variant: variants.variants[0]!, instance: instances.instances[0]! };
  }

  it("lists all seven templates and validates prompt requests", async () => {
    const { inject, variant, instance } = await setup();
    const templates = (await (
      await inject({ method: "GET", url: "/api/v1/prompt-templates" })
    ).json()) as PromptTemplatesResponse;
    expect(templates.templates.map((template) => template.action)).toEqual([
      "inspect",
      "edit",
      "disable",
      "unlink",
      "archive",
      "delete",
      "repair-link",
    ]);

    const missingInstruction = await inject({
      method: "POST",
      url: "/api/v1/prompts/preview",
      payload: {
        action: "edit",
        targetVariantId: variant.id,
        selectedInstanceIds: [instance.id],
        mode: "safe",
        agentFlavor: "generic",
      },
    });
    expect(missingInstruction.statusCode).toBe(400);
    expect(missingInstruction.json().error).toBe("invalid-prompt-request");

    const unknown = await inject({
      method: "POST",
      url: "/api/v1/prompts/preview",
      payload: {
        action: "inspect",
        targetVariantId: "unknown",
        selectedInstanceIds: [instance.id],
        mode: "safe",
        agentFlavor: "generic",
      },
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe("unknown-variant");
  });

  it("grounds a high-risk shared-root delete prompt and stores metadata only", async () => {
    const { inject, context, variant, instance } = await setup();
    const response = await inject({
      method: "POST",
      url: "/api/v1/prompts/preview",
      payload: {
        action: "delete",
        targetVariantId: variant.id,
        selectedInstanceIds: [instance.id],
        selectedPlatformIds: ["codex"],
        userInstruction: "SECRET-INSTRUCTION-MUST-NOT-BE-STORED",
        mode: "safe",
        agentFlavor: "codex",
        saveHistory: true,
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as PromptPreviewResponse;
    expect(body.historyEntryId).not.toBeNull();
    expect(body.generated.generatedFromSnapshotId).toMatch(/^\d{8}T\d{9}Z-[a-f0-9]{6}$/);
    expect(body.generated.affectedPaths).toContain(instance.lexicalPath);
    expect(body.generated.affectedPlatforms).toContain("codex");
    expect(body.generated.riskLevel).toBe("high");
    expect(body.generated.prompt).toContain("Do not permanently delete in this task.");
    expect(body.generated.prompt).toContain("Archive mappings:");
    expect(body.generated.prompt).toContain("SECRET-INSTRUCTION-MUST-NOT-BE-STORED");

    const history = (await (
      await inject({ method: "GET", url: "/api/v1/prompts/history" })
    ).json()) as PromptHistoryResponse;
    expect(history.entries).toHaveLength(1);
    expect(history.entries[0]).toMatchObject({
      action: "delete",
      targetVariantId: variant.id,
      selectedInstanceIds: [instance.id],
      userInstructionProvided: true,
      riskLevel: "high",
    });
    const rawHistory = await fs.readFile(context.promptHistoryFile, "utf8");
    expect(rawHistory).not.toContain("SECRET-INSTRUCTION-MUST-NOT-BE-STORED");
    expect(rawHistory).not.toContain("## Required preflight");
  });

  it("does not save history unless explicitly requested", async () => {
    const { inject, variant, instance } = await setup();
    const response = await inject({
      method: "POST",
      url: "/api/v1/prompts/preview",
      payload: {
        action: "inspect",
        targetVariantId: variant.id,
        selectedInstanceIds: [instance.id],
        mode: "advanced",
        agentFlavor: "claude-code",
      },
    });
    expect((response.json() as PromptPreviewResponse).historyEntryId).toBeNull();
    const history = (await (
      await inject({ method: "GET", url: "/api/v1/prompts/history" })
    ).json()) as PromptHistoryResponse;
    expect(history.entries).toEqual([]);
  });
});
