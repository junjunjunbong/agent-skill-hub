// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PlatformsResponse } from "../../src/shared/contracts/platforms.js";
import type { ProblemsResponse } from "../../src/shared/contracts/problems.js";
import type {
  InstanceDetailResponse,
  InstancesResponse,
  ProjectsResponse,
  ScanResponse,
  SkillVariantDetailResponse,
  SkillVariantsResponse,
} from "../../src/shared/contracts/scans.js";
import type {
  PlatformObservationDto,
  SkillGroupDto,
  SkillInstanceDto,
  SkillVariantDto,
} from "../../src/shared/contracts/skills.js";
import { App } from "../../src/web/App.js";
import { changesFixture, scanHistoryFixture } from "../helpers/change-fixtures.js";

const payload: PlatformsResponse = {
  os: "darwin",
  homeDir: "/Users/test",
  generatedAt: "2026-07-17T00:00:00.000Z",
  platforms: [
    {
      id: "claude-code",
      displayName: "Claude Code",
      category: "coding",
      builtin: true,
      enabledByDefault: true,
      sharedRootGroup: null,
      detection: "detected",
      globalRoots: [
        {
          rootId: "a".repeat(64),
          template: "$HOME/.claude/skills",
          expandedPath: "/Users/test/.claude/skills",
          os: ["darwin", "linux", "win32"],
          priority: 100,
          status: "exists-with-skills",
          linkType: "directory",
          realPath: "/Users/test/.claude/skills",
          skillDirCount: 3,
          sharedWithPlatformIds: [],
        },
      ],
      projectRootPatterns: [".claude/skills"],
    },
    {
      id: "my-agent",
      displayName: "My Agent",
      category: "custom",
      builtin: false,
      enabledByDefault: true,
      sharedRootGroup: null,
      detection: "not-detected",
      globalRoots: [],
      projectRootPatterns: [],
    },
  ],
  scanRoots: [
    {
      rootId: "b".repeat(64),
      path: "/Users/test/.agents/skills",
      realPath: "/Users/test/.agents/skills",
      status: "exists-with-skills",
      scannable: true,
      platformIds: ["codex", "warp"],
      sourceLabel: "Central Skills",
    },
  ],
};

const group: SkillGroupDto = {
  id: "g".repeat(64),
  normalizedName: "test-skill",
  displayName: "Test Skill",
  variantIds: ["v".repeat(64)],
  instanceCount: 1,
  platformIds: ["claude-code"],
};

const variant: SkillVariantDto = {
  id: "v".repeat(64),
  groupId: group.id,
  skillMdHash: "c".repeat(64),
  manifestHash: "m".repeat(64),
  name: "Test Skill",
  description: "A fixture skill",
  frontmatter: { name: "Test Skill", description: "A fixture skill" },
  rawFrontmatterPreview: null,
  instanceIds: ["i".repeat(64)],
  health: { errorCount: 0, warningCount: 0, infoCount: 0 },
};

const instance: SkillInstanceDto = {
  id: "i".repeat(64),
  variantId: variant.id,
  lexicalPath: "/Users/test/.claude/skills/test-skill",
  resolvedPath: "/Users/test/.claude/skills/test-skill",
  skillMdPath: "/Users/test/.claude/skills/test-skill/SKILL.md",
  scope: "global",
  linkType: "directory",
  symlinkTarget: null,
  readOnly: false,
  projectId: null,
  sourceRootId: "b".repeat(64),
  modifiedAt: "2026-07-17T00:00:00.000Z",
  sizeBytes: 128,
  fileCount: 1,
  treeTruncated: false,
  nestedSkillDirs: [],
  issues: [],
};

const observation: PlatformObservationDto = {
  id: "o".repeat(64),
  platformId: "claude-code",
  instanceId: instance.id,
  rootId: instance.sourceRootId,
  sourceKind: "native",
  effectiveScope: "global",
  readOnly: false,
  detectedAt: "2026-07-17T00:00:00.000Z",
};

const scanPayload: ScanResponse = {
  summary: {
    scanId: "20260717T000000000Z-abcdef",
    generatedAt: "2026-07-17T00:00:00.000Z",
    os: "darwin",
    homeDir: "/Users/test",
    projects: [],
    roots: [
      {
        rootId: instance.sourceRootId,
        path: "/Users/test/.claude/skills",
        realPath: "/Users/test/.claude/skills",
        scope: "global",
        projectId: null,
        platformIds: ["claude-code"],
        status: "exists-with-skills",
        scanned: true,
        instanceCount: 1,
        sourceLabel: null,
        issues: [],
      },
    ],
    stats: {
      startedAt: "2026-07-17T00:00:00.000Z",
      durationMs: 12,
      rootsResolved: 1,
      rootsScanned: 1,
      groupCount: 1,
      variantCount: 1,
      instanceCount: 1,
      observationCount: 1,
      issueCount: 0,
      hashCacheHits: 0,
      hashCacheMisses: 1,
    },
  },
};

const variantsPayload: SkillVariantsResponse = {
  scanId: scanPayload.summary.scanId,
  generatedAt: scanPayload.summary.generatedAt,
  variants: [variant],
};

const instancesPayload: InstancesResponse = {
  scanId: scanPayload.summary.scanId,
  generatedAt: scanPayload.summary.generatedAt,
  instances: [instance],
  observations: [observation],
};

const problemsPayload: ProblemsResponse = {
  scanId: scanPayload.summary.scanId,
  generatedAt: scanPayload.summary.generatedAt,
  summary: { total: 1, errorCount: 0, warningCount: 1, infoCount: 0, byRule: { H004: 1 } },
  problems: [
    {
      id: "problem-1",
      ruleId: "H004",
      code: "missing-name",
      title: "Missing name",
      severity: "warning",
      message: "frontmatter has no name field",
      target: {
        kind: "instance",
        id: instance.id,
        label: variant.name,
        path: instance.lexicalPath,
        variantId: variant.id,
        platformIds: ["claude-code"],
      },
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stubApi({ withScan = false, fail = false } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      if (fail) {
        return jsonResponse({ error: "boom", message: "backend unavailable" }, 500);
      }
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "/api/v1/platforms") {
        return jsonResponse(payload);
      }
      if (url === "/api/v1/scans/current") {
        return withScan
          ? jsonResponse(scanPayload)
          : jsonResponse({ error: "no-scan", message: "no scan" }, 404);
      }
      if (url === "/api/v1/scans") {
        return jsonResponse(withScan ? scanHistoryFixture : { currentScanId: null, scans: [] });
      }
      if (url.startsWith("/api/v1/changes?")) {
        return jsonResponse(changesFixture);
      }
      if (url === "/api/v1/skill-variants") {
        return jsonResponse(
          withScan ? variantsPayload : { scanId: null, generatedAt: null, variants: [] },
        );
      }
      if (url === `/api/v1/skill-variants/${variant.id}`) {
        return jsonResponse({
          scanId: scanPayload.summary.scanId,
          variant,
          group,
          instances: [instance],
        } satisfies SkillVariantDetailResponse);
      }
      if (url === "/api/v1/instances") {
        return jsonResponse(
          withScan
            ? instancesPayload
            : { scanId: null, generatedAt: null, instances: [], observations: [] },
        );
      }
      if (url === "/api/v1/problems") {
        return jsonResponse(
          withScan
            ? problemsPayload
            : {
                scanId: null,
                generatedAt: null,
                summary: {
                  total: 0,
                  errorCount: 0,
                  warningCount: 0,
                  infoCount: 0,
                  byRule: {},
                },
                problems: [],
              },
        );
      }
      if (url === "/api/v1/prompt-templates") {
        return jsonResponse({
          templates: [
            {
              action: "inspect",
              label: "Inspect",
              description: "Inspect without changes.",
              requiresInstruction: false,
              mutation: false,
              supportedAgentFlavors: ["generic", "codex", "claude-code"],
            },
          ],
        });
      }
      if (url === "/api/v1/prompts/history") {
        return jsonResponse({ entries: [] });
      }
      if (url === `/api/v1/instances/${instance.id}`) {
        return jsonResponse({
          scanId: scanPayload.summary.scanId,
          instance,
          variant,
          group,
          observations: [observation],
        } satisfies InstanceDetailResponse);
      }
      if (url === `/api/v1/instances/${instance.id}/skill-md`) {
        return jsonResponse({
          instanceId: instance.id,
          path: instance.skillMdPath,
          sizeBytes: 46,
          truncated: false,
          content: "---\nname: Test Skill\n---\n\n# Test Skill",
        });
      }
      if (url === `/api/v1/instances/${instance.id}/tree`) {
        return jsonResponse({
          instanceId: instance.id,
          entries: [
            {
              path: "SKILL.md",
              kind: "file",
              sizeBytes: 46,
              modifiedAt: "2026-07-17T00:00:00.000Z",
            },
          ],
          truncated: false,
        });
      }
      if (url === "/api/v1/projects") {
        return jsonResponse({ projects: [] } satisfies ProjectsResponse);
      }
      return jsonResponse({ error: "not-found", message: `unmocked ${url}` }, 404);
    }),
  );
}

function renderApp() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>,
  );
}

describe("App", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.location.hash = "";
  });

  it("renders the dashboard with registry stats and shared roots", async () => {
    stubApi();

    renderApp();
    expect(await screen.findByRole("heading", { name: "Dashboard" })).toBeDefined();
    expect(await screen.findByText("Central Skills")).toBeDefined();
    expect(screen.getByText(/codex, warp/)).toBeDefined();
  });

  it("navigates to Platforms and renders one card per platform", async () => {
    stubApi();

    renderApp();
    fireEvent.click(screen.getByRole("link", { name: "Platforms" }));
    expect(await screen.findByText("Claude Code")).toBeDefined();
    expect(screen.getByText("My Agent")).toBeDefined();
    expect(screen.getByText("Delete custom platform")).toBeDefined();
    expect(screen.getByText("$HOME/.claude/skills")).toBeDefined();
  });

  it("routes to every Phase 3 inventory index", async () => {
    stubApi({ withScan: true });
    renderApp();

    fireEvent.click(screen.getByRole("link", { name: "All Skills" }));
    expect(await screen.findByRole("heading", { name: "All Skills" })).toBeDefined();
    expect(screen.getByText(/1 skill variants/)).toBeDefined();

    fireEvent.click(screen.getByRole("link", { name: "All Instances" }));
    expect(await screen.findByRole("heading", { name: "All Instances" })).toBeDefined();
    expect(screen.getByText(/1 filesystem entries/)).toBeDefined();

    fireEvent.click(screen.getByRole("link", { name: "Projects" }));
    expect(await screen.findByRole("heading", { name: "Projects" })).toBeDefined();
    expect(screen.getByText("No approved projects")).toBeDefined();
  });

  it("routes to the Phase 4 Problems screen and links findings to instances", async () => {
    stubApi({ withScan: true });
    renderApp();

    fireEvent.click(screen.getByRole("link", { name: "Problems" }));
    expect(await screen.findByRole("heading", { name: "Problems" })).toBeDefined();
    expect(screen.getByText(/1 findings/)).toBeDefined();
    expect(screen.getByRole("table", { name: "Health problems" })).toBeDefined();
  });

  it("routes to the Phase 4 Changes screen with snapshot history", async () => {
    stubApi({ withScan: true });
    renderApp();

    fireEvent.click(screen.getByRole("link", { name: "Changes" }));
    expect(await screen.findByRole("heading", { name: "Changes" })).toBeDefined();
    expect(await screen.findByRole("table", { name: "Snapshot changes" })).toBeDefined();
    expect(screen.getByRole("list", { name: "Snapshot history" }).children).toHaveLength(2);
  });

  it("routes to the Phase 5 Prompt Center", async () => {
    stubApi({ withScan: true });
    renderApp();

    fireEvent.click(screen.getByRole("link", { name: "Prompt Center" }));
    expect(await screen.findByRole("heading", { name: "Prompt Center" })).toBeDefined();
    expect(screen.getByLabelText("Skill variant")).toBeDefined();
    expect(screen.getByRole("button", { name: "Generate preview" })).toBeDefined();
  });

  it("supports deep links to skill and instance details", async () => {
    stubApi({ withScan: true });
    window.location.hash = `#/skills/${variant.id}`;
    renderApp();

    expect(await screen.findByRole("heading", { name: "Test Skill" })).toBeDefined();
    expect(await screen.findByRole("heading", { name: "SKILL.md preview" })).toBeDefined();

    window.location.hash = `#/instances/${instance.id}`;
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(await screen.findByRole("heading", { name: "File tree" })).toBeDefined();
    expect(await screen.findByText("Platform visibility (1)")).toBeDefined();
  });

  it("shows the API error instead of hiding failures", async () => {
    stubApi({ fail: true });

    renderApp();
    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByText(/backend unavailable/)).toBeDefined();
  });
});
