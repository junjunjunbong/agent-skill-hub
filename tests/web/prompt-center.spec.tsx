// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PromptCenterPage } from "../../src/web/pages/PromptCenterPage.js";
import type { InstancesResponse, SkillVariantsResponse } from "../../src/shared/contracts/scans.js";
import type {
  PromptPreviewResponse,
  PromptTemplatesResponse,
} from "../../src/shared/contracts/prompts.js";

const variants: SkillVariantsResponse = {
  scanId: "20260717T120000000Z-abcdef",
  generatedAt: "2026-07-17T12:00:00.000Z",
  variants: [
    {
      id: "variant",
      groupId: "group",
      skillMdHash: "hash",
      manifestHash: "manifest",
      name: "Test Skill",
      description: "fixture",
      frontmatter: { name: "Test Skill" },
      rawFrontmatterPreview: null,
      instanceIds: ["instance"],
      health: { errorCount: 0, warningCount: 0, infoCount: 0 },
    },
  ],
};

const instances: InstancesResponse = {
  scanId: variants.scanId,
  generatedAt: variants.generatedAt,
  instances: [
    {
      id: "instance",
      variantId: "variant",
      lexicalPath: "/Users/test/.agents/skills/test-skill",
      resolvedPath: "/Users/test/.agents/skills/test-skill",
      skillMdPath: "/Users/test/.agents/skills/test-skill/SKILL.md",
      scope: "global",
      linkType: "directory",
      symlinkTarget: null,
      readOnly: false,
      projectId: null,
      sourceRootId: "root",
      modifiedAt: null,
      sizeBytes: 10,
      fileCount: 1,
      treeTruncated: false,
      nestedSkillDirs: [],
      issues: [],
    },
  ],
  observations: [
    {
      id: "observation",
      platformId: "codex",
      instanceId: "instance",
      rootId: "root",
      sourceKind: "shared",
      effectiveScope: "global",
      readOnly: false,
      detectedAt: "2026-07-17T12:00:00.000Z",
    },
  ],
};

const templates: PromptTemplatesResponse = {
  templates: [
    {
      action: "inspect",
      label: "Inspect",
      description: "Inspect without changing files.",
      requiresInstruction: false,
      mutation: false,
      supportedAgentFlavors: ["generic", "codex", "claude-code"],
    },
    {
      action: "edit",
      label: "Edit",
      description: "Apply a minimal edit.",
      requiresInstruction: true,
      mutation: true,
      supportedAgentFlavors: ["generic", "codex", "claude-code"],
    },
  ],
};

const preview: PromptPreviewResponse = {
  historyEntryId: null,
  generated: {
    title: "Inspect Test Skill",
    prompt: "Generated safe agent prompt",
    affectedPaths: ["/Users/test/.agents/skills/test-skill"],
    affectedPlatforms: ["codex"],
    warnings: [],
    riskLevel: "low",
    generatedFromSnapshotId: variants.scanId!,
    impacts: [
      {
        instanceId: "instance",
        lexicalPath: "/Users/test/.agents/skills/test-skill",
        resolvedPath: "/Users/test/.agents/skills/test-skill",
        linkType: "directory",
        symlinkTarget: null,
        scope: "global",
        readOnly: false,
        platformIds: ["codex"],
        selectedPlatformIds: ["codex"],
        sharedRoot: true,
      },
    ],
  },
};

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function renderPage(initialInstanceId?: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/v1/skill-variants") return response(variants);
      if (url === "/api/v1/instances") return response(instances);
      if (url === "/api/v1/prompt-templates") return response(templates);
      if (url === "/api/v1/prompts/history") return response({ entries: [] });
      if (url === "/api/v1/prompts/preview" && init?.method === "POST") return response(preview);
      return new Response("not found", { status: 404 });
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <PromptCenterPage
        initialVariantId="variant"
        {...(initialInstanceId === undefined ? {} : { initialInstanceId })}
      />
    </QueryClientProvider>,
  );
}

describe("Prompt Center", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("selects scope, generates an impact preview, and copies the prompt", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    renderPage("instance");

    expect(await screen.findByRole("heading", { name: "Prompt Center" })).toBeDefined();
    expect((screen.getByLabelText("Skill variant") as HTMLSelectElement).value).toBe("variant");
    expect(screen.getByText("/Users/test/.agents/skills/test-skill")).toBeDefined();
    expect(screen.getByText("codex")).toBeDefined();

    // Platform auto-selection settles over an effect cascade after data
    // arrives; a user clicks once the button is enabled, so the test waits
    // for exactly that.
    const genButton = screen.getByRole("button", { name: "Generate preview" }) as HTMLButtonElement;
    await waitFor(() => expect(genButton.disabled).toBe(false));
    fireEvent.click(genButton);
    expect(await screen.findByRole("region", { name: "Prompt preview" })).toBeDefined();
    expect(screen.getByText("low risk")).toBeDefined();
    expect((screen.getByLabelText("Generated agent prompt") as HTMLTextAreaElement).value).toBe(
      "Generated safe agent prompt",
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(writeText).toHaveBeenCalledWith("Generated safe agent prompt");
  });

  it("requires an instruction before enabling Edit preview", async () => {
    renderPage("instance");
    await screen.findByRole("heading", { name: "Prompt Center" });
    fireEvent.change(screen.getByLabelText("Prompt action"), { target: { value: "edit" } });
    const button = screen.getByRole("button", { name: "Generate preview" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("User instruction"), {
      target: { value: "Tighten the validation" },
    });
    expect(button.disabled).toBe(false);
  });

  it("selects no instance by default without a deep-linked instance", async () => {
    renderPage();
    const checkbox = (await screen.findByRole("checkbox", {
      name: /\.agents\/skills\/test-skill/,
    })) as HTMLInputElement;
    const button = screen.getByRole("button", { name: "Generate preview" }) as HTMLButtonElement;
    expect(checkbox.checked).toBe(false);
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Select an instance to see its observing platforms.")).toBeDefined();

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    await waitFor(() => expect(button.disabled).toBe(false));
  });
});
