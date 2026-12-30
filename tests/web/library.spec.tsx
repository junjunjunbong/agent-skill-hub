// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import type {
  CatalogAcceptCurrentResult,
  CatalogForgetInstallationResult,
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogImportResult,
  CatalogInstallationCheckDto,
  CatalogListResponse,
  CatalogRevisionDto,
  CatalogRevisionManifestDto,
  CatalogSkillDetailDto,
  CatalogSkillDto,
  CatalogSkillSummaryDto,
  CatalogSourceDto,
  ManagedInstallationDto,
} from "../../src/shared/contracts/catalog.js";
import type { InstanceDetailResponse } from "../../src/shared/contracts/scans.js";
import type {
  SkillGroupDto,
  SkillInstanceDto,
  SkillVariantDto,
} from "../../src/shared/contracts/skills.js";
import { App } from "../../src/web/App.js";
import { InstancePage } from "../../src/web/pages/InstancePage.js";
import { LibraryPage } from "../../src/web/pages/LibraryPage.js";
import { LibrarySkillPage } from "../../src/web/pages/LibrarySkillPage.js";

const NOW = "2026-12-30T00:00:00.000Z";
const API = "/api/v1/catalog";

const health: CatalogHealthDto = {
  initialized: true,
  suspended: false,
  suspendReason: null,
  schemaVersion: 1,
  deviceId: "device-1",
  skillCount: 2,
  revisionCount: 7,
  installationCount: 5,
  objectCount: 41,
  totalObjectBytes: 2048,
};

const suspendedHealth: CatalogHealthDto = {
  ...health,
  suspended: true,
  suspendReason: "integrity check failed: malformed page 7",
};

const emptyHealth: CatalogHealthDto = {
  ...health,
  initialized: false,
  skillCount: 0,
  revisionCount: 0,
  installationCount: 0,
  objectCount: 0,
  totalObjectBytes: 0,
};

const rootRevision: CatalogRevisionDto = {
  revisionId: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  skillId: "skill/1",
  parentRevisionIds: [],
  treeDigest: "a1".repeat(32),
  manifestFormat: 1,
  skillMdHash: "c".repeat(64),
  fileCount: 1,
  totalBytes: 100,
  entryName: "deploy-helper",
  hasScripts: false,
  hasHooks: false,
  hasMcpConfig: false,
  sourceId: "source-1",
  note: null,
  createdAt: NOW,
};

const headRevision: CatalogRevisionDto = {
  ...rootRevision,
  revisionId: "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  parentRevisionIds: [rootRevision.revisionId],
  treeDigest: "b2".repeat(32),
  fileCount: 3,
  totalBytes: 4096,
  hasScripts: true,
  hasMcpConfig: true,
  note: "added the rollout script",
};

const skill: CatalogSkillDto = {
  skillId: "skill/1",
  slug: "deploy-helper",
  displayName: "Deploy Helper",
  lifecycleState: "active",
  headRevisionId: headRevision.revisionId,
  createdAt: NOW,
  updatedAt: NOW,
};

const noDrift = { current: 0, drifted: 0, missing: 0, unverified: 0, replaced: 0 };

const activeSummary: CatalogSkillSummaryDto = {
  ...skill,
  headRevision,
  revisionCount: 2,
  installationCount: 5,
  driftCounts: { current: 2, drifted: 1, missing: 1, unverified: 0, replaced: 1 },
};

const retiredSummary: CatalogSkillSummaryDto = {
  ...skill,
  skillId: "skill-2",
  slug: "old-notes",
  displayName: "Old Notes",
  lifecycleState: "retired",
  headRevisionId: null,
  headRevision: null,
  revisionCount: 0,
  installationCount: 0,
  driftCounts: noDrift,
};

const manifest: CatalogRevisionManifestDto = {
  formatVersion: 1,
  algorithm: "sha256",
  treeDigest: headRevision.treeDigest,
  entries: [
    { path: "SKILL.md", type: "file", sizeBytes: 512, digest: "d4".repeat(32), executable: false },
    {
      path: "scripts/rollout.sh",
      type: "file",
      sizeBytes: 3584,
      digest: "e5".repeat(32),
      executable: true,
    },
  ],
};

const installation: ManagedInstallationDto = {
  installationId: "installation-1",
  skillId: skill.skillId,
  installedRevisionId: headRevision.revisionId,
  installedTreeDigest: headRevision.treeDigest,
  lexicalPath: "/home/test/.claude/skills/deploy-helper",
  realPath: "/home/test/.claude/skills/deploy-helper",
  rootId: "root-1",
  platformId: "claude-code",
  scope: "global",
  deployMode: "copy",
  markerNonce: "nonce",
  driftState: "current",
  lastVerifiedAt: NOW,
  createdAt: NOW,
  updatedAt: NOW,
};

const driftedInstallation: ManagedInstallationDto = {
  ...installation,
  installationId: "installation-2",
  lexicalPath: "/work/app/.claude/skills/deploy-helper",
  scope: "project",
  deployMode: "adopted-in-place",
  markerNonce: null,
  driftState: "drifted",
  lastVerifiedAt: null,
};

const source: CatalogSourceDto = {
  sourceId: "source-1",
  kind: "local-unmanaged",
  upstreamRef: null,
  localOrigin: "/home/test/origin/deploy-helper",
  trustState: "local-trusted",
  createdAt: NOW,
};

const skillDetail: CatalogSkillDetailDto = {
  skill,
  revisions: [headRevision, rootRevision],
  installations: [installation, driftedInstallation],
  sources: [source, { ...source, sourceId: "source-2", kind: "unknown", localOrigin: null }],
};

const check: CatalogInstallationCheckDto = {
  installationId: installation.installationId,
  skillId: skill.skillId,
  lexicalPath: installation.lexicalPath,
  previousState: "current",
  driftState: "current",
  observedTreeDigest: headRevision.treeDigest,
  markerStatus: "verified",
  reasons: [],
  checkedAt: NOW,
};

const fsckReport: CatalogFsckReportDto = {
  ok: true,
  checkedAt: NOW,
  checkedRevisions: 7,
  checkedManifests: 6,
  checkedObjects: 41,
  orphanObjectDigests: [],
  orphanManifestDigests: [],
  issues: [],
};

const group: SkillGroupDto = {
  id: "group-1",
  normalizedName: "deploy-helper",
  displayName: "Deploy Helper",
  variantIds: ["variant-1"],
  instanceCount: 1,
  platformIds: [],
};

const variant: SkillVariantDto = {
  id: "variant-1",
  groupId: group.id,
  skillMdHash: "c".repeat(64),
  manifestHash: "m".repeat(64),
  name: "Deploy Helper",
  description: null,
  frontmatter: {},
  rawFrontmatterPreview: null,
  instanceIds: ["instance-1"],
  health: { errorCount: 0, warningCount: 0, infoCount: 0 },
};

const instance: SkillInstanceDto = {
  id: "instance-1",
  variantId: variant.id,
  lexicalPath: "/home/test/.claude/skills/deploy-helper",
  resolvedPath: "/home/test/.claude/skills/deploy-helper",
  skillMdPath: null,
  scope: "global",
  linkType: "directory",
  symlinkTarget: null,
  readOnly: false,
  projectId: null,
  sourceRootId: "root-1",
  modifiedAt: NOW,
  sizeBytes: 4096,
  fileCount: 3,
  treeTruncated: false,
  nestedSkillDirs: [],
  issues: [],
};

const importResult: CatalogImportResult = {
  skill,
  revision: headRevision,
  source,
  storedObjectCount: 3,
  reusedObjectCount: 0,
  warnings: [
    "The package contains scripts; review them before trusting this skill.",
    "The package contains MCP configuration, which may start external servers.",
  ],
};

interface Call {
  url: string;
  method: string;
  body: unknown;
}

type Reply = { status: number; body: unknown };
/** Keyed by method and URL; a function answers by the current state of the test. */
type Routes = Record<string, Reply | (() => Reply)>;

const ok = (body: unknown): Reply => ({ status: 200, body });
const refuse = (status: number, error: string, message: string): Reply => ({
  status,
  body: { error, message },
});

function instanceRoutes(entry: SkillInstanceDto): Routes {
  const base = `GET /api/v1/instances/${entry.id}`;
  return {
    [base]: ok({
      scanId: "scan-1",
      instance: entry,
      variant,
      group,
      observations: [],
    } satisfies InstanceDetailResponse),
    [`${base}/tree`]: ok({ instanceId: entry.id, entries: [], truncated: false }),
  };
}

function listOf(skills: CatalogSkillSummaryDto[], withHealth = health): Reply {
  return ok({ health: withHealth, skills } satisfies CatalogListResponse);
}

function renderWith(element: ReactElement, routes: Routes) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: init?.body === undefined ? null : JSON.parse(String(init.body)),
      });
      const route = routes[`${method} ${url}`] ?? refuse(404, "not-found", `unmocked ${url}`);
      const { status, body } = typeof route === "function" ? route() : route;
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (child: ReactElement) => (
    <QueryClientProvider client={queryClient}>{child}</QueryClientProvider>
  );
  const view = render(wrap(element));
  return {
    posts: () => calls.filter((call) => call.method === "POST"),
    gets: (url: string) => calls.filter((call) => call.method === "GET" && call.url === url),
    rerender: (next: ReactElement) => view.rerender(wrap(next)),
    /** Asks the server for everything again, as the app does by itself now and then. */
    refresh: () => queryClient.invalidateQueries(),
  };
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("LibraryPage", () => {
  const SKILLS = `GET ${API}/skills`;

  it("summarizes catalog health", async () => {
    renderWith(<LibraryPage />, { [SKILLS]: listOf([activeSummary]) });
    const summary = within(await screen.findByRole("region", { name: "Catalog summary" }));
    const card = (label: string) => summary.getByText(label).parentElement?.textContent;
    expect(card("Managed Skills")).toBe("Managed Skills2");
    expect(card("Revisions")).toBe("Revisions7");
    expect(card("Installations")).toBe("Installations5");
    expect(card("Stored Objects")).toBe("Stored Objects412.0 KiB");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("lists skills with lifecycle, head revision, risk flags, and drift", async () => {
    renderWith(<LibraryPage />, { [SKILLS]: listOf([activeSummary, retiredSummary]) });
    const table = within(await screen.findByRole("table", { name: "Managed skills" }));
    const rowOf = (name: string) => within(table.getByText(name).closest("tr")!);

    const active = rowOf("Deploy Helper");
    expect(active.getByRole("link", { name: "Deploy Helper" }).getAttribute("href")).toBe(
      "#/library/skill%2F1",
    );
    expect(active.getByText("deploy-helper")).toBeDefined();
    expect(active.getByText("active")).toBeDefined();
    expect(active.getByText("b2b2b2b2")).toBeDefined();
    expect(active.getByText("3 files · 4.0 KiB")).toBeDefined();
    expect(active.getByText("scripts")).toBeDefined();
    expect(active.getByText("mcp")).toBeDefined();
    expect(active.queryByText("hooks")).toBeNull();
    expect(active.getByText("2 current").className).toContain("emerald");
    expect(active.getByText("1 drifted").className).toContain("amber");
    expect(active.getByText("1 missing").className).toContain("red");
    expect(active.getByText("1 replaced").className).toContain("red");
    expect(active.queryByText(/unverified/)).toBeNull();

    const retired = rowOf("Old Notes");
    expect(retired.getByText("retired")).toBeDefined();
    expect(retired.getByText("no revision")).toBeDefined();
    expect(retired.queryByText(/current|drifted|missing|replaced/)).toBeNull();
  });

  it("explains an empty library and links to the instances", async () => {
    renderWith(<LibraryPage />, { [SKILLS]: listOf([], emptyHealth) });
    expect(await screen.findByText("Observe → Import → Manage")).toBeDefined();
    expect(
      screen.getByRole("link", { name: "Browse instances to import" }).getAttribute("href"),
    ).toBe("#/instances");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("fails closed when the catalog is suspended", async () => {
    renderWith(<LibraryPage />, { [SKILLS]: listOf([], suspendedHealth) });
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("integrity check failed: malformed page 7");
    expect(banner.textContent).toContain("mutations are halted");
    // Says what to do by hand instead of promising a recovery that does not exist.
    expect(banner.textContent).toContain("Nothing is repaired automatically");
    expect(banner.textContent).toContain("restore its files from a backup by hand");
    expect(screen.queryByRole("button", { name: /reset|recover|repair/i })).toBeNull();
    expect(button("Verify installations").disabled).toBe(true);
    // Diagnosing is what a suspended catalog needs, and fsck changes nothing.
    expect(button("Run fsck").disabled).toBe(false);
    // An unreadable catalog must not look like a new one.
    expect(screen.queryByText("No managed skills yet")).toBeNull();
  });

  it("verifies installations, reports findings, and refreshes the list", async () => {
    const view = renderWith(<LibraryPage />, {
      [SKILLS]: listOf([activeSummary]),
      [`POST ${API}/installations/verify`]: ok({
        checkedAt: NOW,
        results: [
          check,
          {
            ...check,
            installationId: "installation-2",
            lexicalPath: "/work/drifted",
            driftState: "drifted",
            reasons: ["tree-digest-mismatch"],
          },
          {
            ...check,
            installationId: "installation-3",
            lexicalPath: "/work/gone",
            driftState: "missing",
            reasons: ["path-missing"],
          },
        ],
      }),
    });
    await screen.findByRole("table", { name: "Managed skills" });
    fireEvent.click(button("Verify installations"));

    const result = await screen.findByRole("status", { name: "Verification result" });
    expect(result.textContent).toContain(
      "Installations checked: 3 · 1 current · 1 drifted · 1 missing · 0 unverified · 0 replaced",
    );
    expect(within(result).getByText("/work/drifted")).toBeDefined();
    expect(within(result).getByText("path-missing")).toBeDefined();
    expect(within(result).queryByText(check.lexicalPath)).toBeNull();
    expect(view.posts()).toEqual([
      { url: `${API}/installations/verify`, method: "POST", body: {} },
    ]);
    expect(view.gets(`${API}/skills`)).toHaveLength(2);
  });

  it.each([
    [0, "0 files · 4.0 KiB"],
    [1, "1 file · 4.0 KiB"],
    [2, "2 files · 4.0 KiB"],
  ])("counts %i files as such", async (fileCount, shown) => {
    renderWith(<LibraryPage />, {
      [SKILLS]: listOf([{ ...activeSummary, headRevision: { ...headRevision, fileCount } }]),
    });
    expect(await screen.findByText(shown)).toBeDefined();
  });

  it.each([
    ["no installation", [undefined, []], null],
    [
      "one installation",
      [[".venv", "node_modules"], undefined],
      "1 installation has local runtime directories (.venv, node_modules) skipped from content checks",
    ],
    [
      "several installations, naming each directory once",
      [[".venv"], [".venv", "venv"]],
      "2 installations have local runtime directories (.venv, venv) skipped from content checks",
    ],
    [
      "a path that tries to disguise itself",
      [["a\u202eb/.venv"]],
      "1 installation has local runtime directories (a\\u202eb/.venv) skipped from content checks",
    ],
  ])("notes skipped runtime directories of %s", async (_, runtimeDirs, note) => {
    renderWith(<LibraryPage />, {
      [SKILLS]: listOf([activeSummary]),
      [`POST ${API}/installations/verify`]: ok({
        checkedAt: NOW,
        results: runtimeDirs.map((runtimeDirsPresent, index) => ({
          ...check,
          installationId: `installation-${index}`,
          runtimeDirsPresent,
        })),
      }),
    });
    await screen.findByRole("table", { name: "Managed skills" });
    fireEvent.click(button("Verify installations"));
    const result = within(await screen.findByRole("status", { name: "Verification result" }));
    if (note === null) {
      expect(result.queryByText(/runtime directories/)).toBeNull();
    } else {
      expect(result.getByText(note)).toBeDefined();
    }
    // It is no finding: the installations are still listed as current only.
    expect(result.queryByRole("list")).toBeNull();
  });

  it("shows a refused verification and picks up the suspension behind it", async () => {
    let suspended = false;
    renderWith(<LibraryPage />, {
      [SKILLS]: () => listOf([activeSummary], suspended ? suspendedHealth : health),
      [`POST ${API}/installations/verify`]: () => {
        suspended = true;
        return refuse(409, "catalog-suspended", "the skill catalog is suspended");
      },
    });
    await screen.findByRole("table", { name: "Managed skills" });
    fireEvent.click(button("Verify installations"));
    expect(
      await screen.findByText("Could not verify installations: the skill catalog is suspended"),
    ).toBeDefined();
    expect(await screen.findByText("Catalog suspended")).toBeDefined();
    expect(button("Verify installations").disabled).toBe(true);
  });

  it("reports a clean fsck", async () => {
    const view = renderWith(<LibraryPage />, {
      [SKILLS]: listOf([activeSummary]),
      [`POST ${API}/fsck`]: ok(fsckReport),
    });
    await screen.findByRole("table", { name: "Managed skills" });
    fireEvent.click(button("Run fsck"));
    const result = await screen.findByRole("status", { name: "fsck result" });
    expect(result.textContent).toContain("fsck: ok · errors: 0 · orphans: 0");
    expect(view.posts()).toEqual([{ url: `${API}/fsck`, method: "POST", body: {} }]);
  });

  it("reports fsck errors and orphans as an alert", async () => {
    renderWith(<LibraryPage />, {
      [SKILLS]: listOf([activeSummary]),
      [`POST ${API}/fsck`]: ok({
        ...fsckReport,
        ok: false,
        orphanObjectDigests: ["f6".repeat(32)],
        orphanManifestDigests: ["07".repeat(32)],
        issues: [
          {
            code: "missing-object",
            severity: "error",
            subject: "e5".repeat(32),
            message: "the object is missing",
          },
          {
            code: "orphan-object",
            severity: "warning",
            subject: "f6".repeat(32),
            message: "nothing uses this object",
          },
          {
            code: "orphan-manifest",
            severity: "warning",
            subject: "07".repeat(32),
            message: "no revision uses this manifest",
          },
        ],
      } satisfies CatalogFsckReportDto),
    });
    await screen.findByRole("table", { name: "Managed skills" });
    fireEvent.click(button("Run fsck"));
    const result = await screen.findByRole("alert", { name: "fsck result" });
    expect(result.textContent).toContain("fsck: errors found · errors: 1 · orphans: 2");
    expect(within(result).getByText("missing-object")).toBeDefined();
  });

  it("escapes what the server says when it quotes untrusted text", async () => {
    const quoted = "bad\u202e page\u001b[2K";
    const shown = "bad\\u202e page\\u001b[2K";
    renderWith(<LibraryPage />, {
      [`GET ${API}/skills`]: listOf([activeSummary], { ...suspendedHealth, suspendReason: quoted }),
      [`POST ${API}/fsck`]: ok({
        ...fsckReport,
        ok: false,
        issues: [
          { severity: "error", code: "missing-object", subject: "\u202esubject", message: quoted },
        ],
      } satisfies CatalogFsckReportDto),
    });
    expect((await screen.findByRole("alert")).textContent).toContain(shown);
    fireEvent.click(button("Run fsck"));
    const result = await screen.findByRole("alert", { name: "fsck result" });
    expect(result.textContent).toContain(shown);
    expect(document.body.innerHTML).not.toMatch(/[\p{Cc}\u202e]/u);
  });

  it("escapes a refusal that quotes untrusted text", async () => {
    const refusal = refuse(409, "catalog-busy", "locked by \u202epid 1");
    renderWith(<LibraryPage />, {
      [`GET ${API}/skills`]: listOf([activeSummary]),
      [`POST ${API}/fsck`]: refusal,
      [`POST ${API}/installations/verify`]: refusal,
    });
    await screen.findByRole("table", { name: "Managed skills" });
    fireEvent.click(button("Run fsck"));
    await screen.findByText("Could not run fsck: locked by \\u202epid 1");
    fireEvent.click(button("Verify installations"));
    await screen.findByText("Could not verify installations: locked by \\u202epid 1");
  });

  it("surfaces a load failure and still offers fsck", async () => {
    renderWith(<LibraryPage />, {
      [SKILLS]: refuse(500, "catalog-unavailable", "catalog.db cannot be opened"),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Failed to load library: catalog.db cannot be opened",
    );
    expect(button("Run fsck").disabled).toBe(false);
    expect(screen.queryByText("No managed skills yet")).toBeNull();
  });
});

describe("LibrarySkillPage", () => {
  const DETAIL_URL = `${API}/skills/skill%2F1`;
  const CONFIRM = "I understand this marks the skill retired without deleting immutable revisions";
  const routes: Routes = {
    [`GET ${DETAIL_URL}`]: ok(skillDetail),
    [`GET ${API}/health`]: ok(health),
  };
  const page = <LibrarySkillPage skillId={skill.skillId} />;
  const detailWith = (...installations: ManagedInstallationDto[]): Reply =>
    ok({ ...skillDetail, installations } satisfies CatalogSkillDetailDto);
  const findRow = async ({ lexicalPath }: ManagedInstallationDto) => {
    const list = within(await screen.findByRole("list", { name: "Managed installations" }));
    return within(list.getByText(lexicalPath).closest("li")!);
  };

  it("renders the revision history with parents, risks, and notes", async () => {
    renderWith(page, routes);
    expect(await screen.findByRole("heading", { name: "Deploy Helper" })).toBeDefined();
    const breadcrumb = within(screen.getByRole("navigation", { name: "Breadcrumb" }));
    expect(breadcrumb.getByRole("link", { name: "Library" }).getAttribute("href")).toBe(
      "#/library",
    );
    expect(screen.getByText("head b2b2b2b2")).toBeDefined();

    const [head, root] = within(
      screen.getByRole("list", { name: "Revision history" }),
    ).getAllByRole("listitem");
    expect(head?.textContent).toContain("Revision 22222222");
    expect(head?.textContent).toContain(
      "tree b2b2b2b2 · parent 11111111 · deploy-helper · 3 files · 4.0 KiB",
    );
    expect(head?.textContent).toContain("added the rollout script");
    expect(within(head!).getByText("head")).toBeDefined();
    expect(within(head!).getByText("scripts")).toBeDefined();
    expect(within(head!).getByText("mcp")).toBeDefined();
    expect(root?.textContent).toContain("Revision 11111111");
    expect(root?.textContent).toContain("tree a1a1a1a1 · root ·");
    expect(within(root!).queryByText("head")).toBeNull();
    expect(within(root!).queryByText("scripts")).toBeNull();
  });

  it("lists every parent of a merge revision", async () => {
    renderWith(page, {
      ...routes,
      [`GET ${DETAIL_URL}`]: ok({
        ...skillDetail,
        revisions: [
          {
            ...headRevision,
            parentRevisionIds: [rootRevision.revisionId, "33333333-cccc-4ccc-8ccc-cccccccccccc"],
          },
        ],
      }),
    });
    const history = await screen.findByRole("list", { name: "Revision history" });
    expect(history.textContent).toContain("parents 11111111 33333333");
  });

  it("loads the read-only manifest of a revision only when it is opened", async () => {
    const revisionUrl = `${API}/revisions/${headRevision.revisionId}`;
    const view = renderWith(page, {
      ...routes,
      [`GET ${revisionUrl}`]: ok({ revision: headRevision, manifest }),
    });
    const toggle = await screen.findByRole("button", { name: /Revision 22222222/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(view.gets(revisionUrl)).toHaveLength(0);

    fireEvent.click(toggle);
    const files = within(await screen.findByRole("table", { name: "Revision files" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const rowOf = (path: string) => files.getByText(path).closest("tr")?.textContent;
    expect(rowOf("SKILL.md")).toBe("SKILL.md512 Bd4d4d4d4");
    expect(rowOf("scripts/rollout.sh")).toBe("scripts/rollout.sh3.5 KiBe5e5e5e5executable");
    const history = within(screen.getByRole("list", { name: "Revision history" }));
    expect(history.queryByRole("textbox")).toBeNull();

    fireEvent.click(toggle);
    expect(screen.queryByRole("table", { name: "Revision files" })).toBeNull();
    // Immutable content is not fetched twice.
    fireEvent.click(toggle);
    expect(screen.getByRole("table", { name: "Revision files" })).toBeDefined();
    expect(view.gets(revisionUrl)).toHaveLength(1);
  });

  it("shows file names that try to disguise themselves for what they are", async () => {
    const [entry] = manifest.entries;
    const paths = ["docs/\u202egnp.exe\u2069", "a\u200fb\u200e.md", "line\nbreak\u001b[2K\u007f"];
    renderWith(page, {
      ...routes,
      [`GET ${API}/revisions/${headRevision.revisionId}`]: ok({
        revision: headRevision,
        manifest: { ...manifest, entries: paths.map((path) => ({ ...entry, path })) },
      }),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Revision 22222222/ }));
    const table = await screen.findByRole("table", { name: "Revision files" });
    for (const shown of [
      "docs/\\u202egnp.exe\\u2069",
      "a\\u200fb\\u200e.md",
      "line\\u000abreak\\u001b[2K\\u007f",
    ]) {
      expect(within(table).getByText(shown)).toBeDefined();
    }
    expect(table.textContent).not.toMatch(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
  });

  it("surfaces a manifest that cannot be read", async () => {
    renderWith(page, {
      ...routes,
      [`GET ${API}/revisions/${headRevision.revisionId}`]: refuse(
        500,
        "manifest-digest-mismatch",
        "the manifest is damaged",
      ),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Revision 22222222/ }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not load manifest: the manifest is damaged",
    );
  });

  it("shows managed installations and sources", async () => {
    renderWith(page, routes);
    const list = within(await screen.findByRole("list", { name: "Managed installations" }));
    const rowOf = (path: string) => within(list.getByText(path).closest("li")!);

    const current = rowOf(installation.lexicalPath);
    expect(current.getByText("current").className).toContain("emerald");
    expect(current.getByText("global")).toBeDefined();
    expect(current.getByText("copy")).toBeDefined();
    expect(current.getByText("marker expected")).toBeDefined();
    expect(current.getByText("b2b2b2b2")).toBeDefined();
    expect(current.queryByText(/Do not overwrite/)).toBeNull();

    const drifted = rowOf(driftedInstallation.lexicalPath);
    expect(drifted.getByText("drifted").className).toContain("amber");
    expect(drifted.getByText("adopted-in-place")).toBeDefined();
    expect(drifted.getByText("DB only")).toBeDefined();
    expect(drifted.getByText("never verified")).toBeDefined();
    const hint = drifted.getByText(/Do not overwrite them silently/).textContent;
    expect(hint).toContain("use Accept current content to keep them");
    expect(hint).toContain("or Forget to stop managing this directory");

    const sources = within(screen.getByRole("list", { name: "Sources" }));
    expect(sources.getByText("local-unmanaged")).toBeDefined();
    expect(sources.getAllByText("local-trusted")).toHaveLength(2);
    expect(sources.getByText("/home/test/origin/deploy-helper")).toBeDefined();
  });

  it("retires a skill only after an explicit confirmation", async () => {
    let retired = false;
    const retiredSkill: CatalogSkillDto = { ...skill, lifecycleState: "retired" };
    const view = renderWith(page, {
      ...routes,
      [`GET ${DETAIL_URL}`]: () => ok({ ...skillDetail, skill: retired ? retiredSkill : skill }),
      [`POST ${DETAIL_URL}/retire`]: () => {
        retired = true;
        return ok(retiredSkill);
      },
    });
    const form = await screen.findByRole("form", { name: "Retire skill" });
    expect(screen.getByLabelText<HTMLInputElement>(CONFIRM).checked).toBe(false);
    expect(button("Retire skill").disabled).toBe(true);
    fireEvent.submit(form);
    expect(view.posts()).toEqual([]);

    fireEvent.click(screen.getByLabelText(CONFIRM));
    fireEvent.click(button("Retire skill"));
    expect(await screen.findByText("retired")).toBeDefined();
    expect(view.posts()).toEqual([
      { url: `${DETAIL_URL}/retire`, method: "POST", body: { confirm: true } },
    ]);
    // A retired skill keeps its history but offers no control to retire it again.
    expect(screen.queryByRole("form", { name: "Retire skill" })).toBeNull();
    expect(screen.getByRole("button", { name: /Revision 22222222/ })).toBeDefined();
  });

  it("surfaces a failed retirement", async () => {
    renderWith(page, {
      ...routes,
      [`POST ${DETAIL_URL}/retire`]: refuse(409, "catalog-busy", "the catalog is locked"),
    });
    fireEvent.click(await screen.findByLabelText(CONFIRM));
    fireEvent.click(button("Retire skill"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not retire skill: the catalog is locked",
    );
  });

  it("blocks retiring while the catalog is suspended", async () => {
    renderWith(page, { ...routes, [`GET ${API}/health`]: ok(suspendedHealth) });
    expect((await screen.findByRole("alert")).textContent).toContain("mutations are halted");
    fireEvent.click(screen.getByLabelText(CONFIRM));
    expect(button("Retire skill").disabled).toBe(true);
  });

  it.each([
    ["verified", "marker verified", "emerald"],
    ["mismatch", "marker mismatch", "red"],
    ["missing", "marker missing", "amber"],
    ["not-expected", "DB only", "zinc"],
    [null, "marker expected", "zinc"],
  ] as const)("shows the marker status %s as '%s'", async (lastMarkerStatus, label, color) => {
    renderWith(page, {
      ...routes,
      [`GET ${DETAIL_URL}`]: detailWith({ ...installation, lastMarkerStatus }),
    });
    const row = await findRow(installation);
    expect(row.getByText(label).className).toContain(color);
    // One badge only: what was found replaces what was expected.
    expect(row.getAllByText(/^marker |^DB only$/)).toHaveLength(1);
  });

  it("escapes an installation path that tries to disguise itself", async () => {
    renderWith(page, {
      ...routes,
      [`GET ${DETAIL_URL}`]: detailWith({ ...installation, lexicalPath: "/work/\u202elliks" }),
    });
    expect(await screen.findByText("/work/\\u202elliks")).toBeDefined();
  });

  it("escapes where a source is from and what a refusal quotes", async () => {
    renderWith(page, {
      ...routes,
      [`GET ${DETAIL_URL}`]: ok({
        ...skillDetail,
        sources: [{ ...source, localOrigin: "/home/\u202elliks", upstreamRef: "git\u2066@host" }],
      } satisfies CatalogSkillDetailDto),
      [`POST ${DETAIL_URL}/retire`]: refuse(409, "catalog-busy", "locked by \u202epid 1"),
    });
    const sources = within(await screen.findByRole("list", { name: "Sources" }));
    expect(sources.getByText("/home/\\u202elliks")).toBeDefined();
    expect(sources.getByText("git\\u2066@host")).toBeDefined();
    fireEvent.click(screen.getByLabelText(CONFIRM));
    fireEvent.click(button("Retire skill"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not retire skill: locked by \\u202epid 1",
    );
  });

  describe("forget", () => {
    const FORGET = "Forget this record only — files on disk will not be deleted";
    // The ID is only an opaque string here, so it must be encoded.
    const target: ManagedInstallationDto = { ...installation, installationId: "installation/1" };
    const FORGET_URL = `${API}/installations/installation%2F1/forget`;
    const targetRoutes: Routes = { ...routes, [`GET ${DETAIL_URL}`]: detailWith(target) };

    it("needs a confirmation, then drops the row and says that the files are left", async () => {
      let forgotten = false;
      const view = renderWith(page, {
        ...routes,
        [`GET ${DETAIL_URL}`]: () => (forgotten ? detailWith() : detailWith(target)),
        [`POST ${FORGET_URL}`]: () => {
          forgotten = true;
          return ok({
            installationId: target.installationId,
            skillId: skill.skillId,
            lexicalPath: target.lexicalPath,
            forgottenAt: NOW,
          } satisfies CatalogForgetInstallationResult);
        },
      });
      const row = await findRow(target);
      expect(row.getByLabelText<HTMLInputElement>(FORGET).checked).toBe(false);
      expect(button("Forget").disabled).toBe(true);
      fireEvent.submit(row.getByRole("form", { name: "Forget installation" }));
      expect(view.posts()).toEqual([]);

      fireEvent.click(row.getByLabelText(FORGET));
      fireEvent.click(button("Forget"));
      expect((await screen.findByRole("status")).textContent).toBe(
        `Forgot ${target.lexicalPath}. Its files were left on disk.`,
      );
      expect(view.posts()).toEqual([{ url: FORGET_URL, method: "POST", body: { confirm: true } }]);
      expect(screen.queryByRole("list", { name: "Managed installations" })).toBeNull();
      expect(screen.getByText(/No directory is managed from this skill/)).toBeDefined();
    });

    it("surfaces a refusal, keeps the row, and picks up the suspension behind it", async () => {
      let suspended = false;
      renderWith(page, {
        ...targetRoutes,
        [`GET ${API}/health`]: () => ok(suspended ? suspendedHealth : health),
        [`POST ${FORGET_URL}`]: () => {
          suspended = true;
          return refuse(409, "catalog-suspended", "the skill catalog is suspended");
        },
      });
      const row = await findRow(target);
      fireEvent.click(row.getByLabelText(FORGET));
      fireEvent.click(button("Forget"));
      expect((await row.findByRole("alert")).textContent).toBe(
        "Could not forget this installation: the skill catalog is suspended",
      );
      expect(await screen.findByText("Catalog suspended")).toBeDefined();
      expect(button("Forget").disabled).toBe(true);
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("is disabled while the catalog is suspended", async () => {
      const view = renderWith(page, {
        ...targetRoutes,
        [`GET ${API}/health`]: ok(suspendedHealth),
      });
      await screen.findByText("Catalog suspended");
      const row = await findRow(target);
      expect(row.getByLabelText<HTMLInputElement>(FORGET).disabled).toBe(true);
      expect(button("Forget").disabled).toBe(true);
      fireEvent.submit(row.getByRole("form", { name: "Forget installation" }));
      expect(view.posts()).toEqual([]);
    });
  });

  describe("accept current content", () => {
    const ACCEPT =
      "Import current disk content as a new immutable revision and re-baseline this installation (requires read-content and update-managed permissions)";
    const ACCEPT_URL = `${API}/installations/${driftedInstallation.installationId}/accept-current`;
    const accepted: ManagedInstallationDto = { ...driftedInstallation, driftState: "current" };
    const acceptResult: CatalogAcceptCurrentResult = {
      installation: accepted,
      revision: { ...headRevision, revisionId: "44444444-dddd-4ddd-8ddd-dddddddddddd" },
      source,
      storedObjectCount: 1,
      reusedObjectCount: 2,
      warnings: [
        "The package contains scripts; review them before trusting this skill.",
        "Skipped a local runtime directory: a\u202eb/.venv",
      ],
    };

    it("is only offered for a drifted installation", async () => {
      const others = (["current", "missing", "unverified", "replaced"] as const).map(
        (driftState): ManagedInstallationDto => ({
          ...installation,
          installationId: `installation-${driftState}`,
          lexicalPath: `/work/${driftState}`,
          driftState,
        }),
      );
      renderWith(page, {
        ...routes,
        [`GET ${DETAIL_URL}`]: detailWith(...others, driftedInstallation),
      });
      const drifted = await findRow(driftedInstallation);
      expect(drifted.getByRole("button", { name: "Accept current content" })).toBeDefined();
      for (const other of others) {
        const row = await findRow(other);
        expect(row.queryByRole("button", { name: "Accept current content" })).toBeNull();
        expect(row.getByRole("button", { name: "Forget" })).toBeDefined();
      }
    });

    it("needs a confirmation, then keeps showing the warnings once the drift is gone", async () => {
      let isAccepted = false;
      const view = renderWith(page, {
        ...routes,
        [`GET ${DETAIL_URL}`]: () => detailWith(isAccepted ? accepted : driftedInstallation),
        [`POST ${ACCEPT_URL}`]: () => {
          isAccepted = true;
          return ok(acceptResult);
        },
      });
      const row = await findRow(driftedInstallation);
      expect(row.getByLabelText<HTMLInputElement>(ACCEPT).checked).toBe(false);
      expect(button("Accept current content").disabled).toBe(true);
      fireEvent.submit(row.getByRole("form", { name: "Accept current content" }));
      expect(view.posts()).toEqual([]);

      const note = row.getByLabelText<HTMLInputElement>("Note (optional)");
      expect(note.maxLength).toBe(1000);
      fireEvent.change(note, { target: { value: "  local fix " } });
      fireEvent.click(row.getByLabelText(ACCEPT));
      fireEvent.click(button("Accept current content"));

      await waitFor(() => expect(row.getByText("current")).toBeDefined());
      expect(row.queryByRole("form", { name: "Accept current content" })).toBeNull();
      expect(row.getByRole("status").textContent).toContain(
        "Accepted the current content as revision 44444444 · tree b2b2b2b2 · 3 files",
      );
      const warnings = within(row.getByRole("list", { name: "Accept warnings" }));
      expect(warnings.getByText(/contains scripts/)).toBeDefined();
      expect(
        warnings.getByText("Skipped a local runtime directory: a\\u202eb/.venv"),
      ).toBeDefined();
      expect(view.posts()).toEqual([
        { url: ACCEPT_URL, method: "POST", body: { note: "local fix", confirm: true } },
      ]);
    });

    it("omits an empty note and points a missing permission to the settings", async () => {
      const view = renderWith(page, {
        ...routes,
        [`GET ${DETAIL_URL}`]: detailWith(driftedInstallation),
        [`POST ${ACCEPT_URL}`]: refuse(403, "permission-denied", "no grant allows update-managed"),
      });
      const row = await findRow(driftedInstallation);
      fireEvent.change(row.getByLabelText("Note (optional)"), { target: { value: "  " } });
      fireEvent.click(row.getByLabelText(ACCEPT));
      fireEvent.click(button("Accept current content"));
      const alert = await row.findByRole("alert");
      expect(alert.textContent).toContain(
        "Could not accept the current content: no grant allows update-managed",
      );
      expect(within(alert).getByRole("link").getAttribute("href")).toBe("#/settings");
      expect(view.posts().map((call) => call.body)).toEqual([{ confirm: true }]);
      await waitFor(() => expect(view.gets(DETAIL_URL)).toHaveLength(2));
      expect(row.queryByRole("status")).toBeNull();
    });

    it("is not offered for a retired skill, which can only be forgotten", async () => {
      renderWith(page, {
        ...routes,
        [`GET ${DETAIL_URL}`]: ok({
          ...skillDetail,
          skill: { ...skill, lifecycleState: "retired" },
          installations: [driftedInstallation],
        } satisfies CatalogSkillDetailDto),
      });
      const row = await findRow(driftedInstallation);
      expect(row.queryByRole("form", { name: "Accept current content" })).toBeNull();
      expect(row.queryByRole("button", { name: "Accept current content" })).toBeNull();
      expect(row.getByRole("form", { name: "Forget installation" })).toBeDefined();
      expect(row.getByRole("button", { name: "Forget" })).toBeDefined();
      const hint = row.getByText(/Do not overwrite them silently/).textContent;
      expect(hint).toContain("use Forget to stop managing this directory");
      expect(hint).not.toContain("Accept current content");
    });

    it("is not offered while the catalog is suspended", async () => {
      renderWith(page, {
        ...routes,
        [`GET ${DETAIL_URL}`]: detailWith(driftedInstallation),
        [`GET ${API}/health`]: ok(suspendedHealth),
      });
      await screen.findByText("Catalog suspended");
      const row = await findRow(driftedInstallation);
      expect(row.queryByRole("button", { name: "Accept current content" })).toBeNull();
      expect(row.getByText(/Do not overwrite/).textContent).not.toContain("Accept current content");
    });
  });

  it("surfaces an unknown skill with a way back", async () => {
    renderWith(page, {
      ...routes,
      [`GET ${DETAIL_URL}`]: refuse(404, "skill-not-found", "no such skill: skill/1"),
    });
    expect((await screen.findByRole("alert")).textContent).toContain("no such skill: skill/1");
    expect(screen.getByRole("link", { name: /Back to Library/ }).getAttribute("href")).toBe(
      "#/library",
    );
  });
});

describe("InstancePage import", () => {
  const IMPORT = `POST ${API}/import`;
  const page = <InstancePage instanceId={instance.id} />;
  const confirmBox = () =>
    screen.getByLabelText<HTMLInputElement>(
      "Confirm importing this directory (requires read-content permission)",
    );
  const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);

  it("imports after confirmation and links to the managed skill with its warnings", async () => {
    const view = renderWith(page, {
      ...instanceRoutes(instance),
      [IMPORT]: { status: 201, body: importResult },
    });
    expect(
      await screen.findByText(
        "Copies files into the local Managed Catalog; your original directory is never modified.",
      ),
    ).toBeDefined();
    expect(confirmBox().checked).toBe(false);
    expect(button("Import to Library").disabled).toBe(true);
    fireEvent.submit(screen.getByRole("form", { name: "Import to Library" }));
    expect(view.posts()).toEqual([]);

    fireEvent.click(confirmBox());
    fireEvent.click(button("Import to Library"));
    const link = within(await screen.findByRole("status")).getByRole("link", {
      name: "Deploy Helper",
    });
    expect(link.getAttribute("href")).toBe("#/library/skill%2F1");
    const warnings = within(screen.getByRole("list", { name: "Import warnings" }));
    expect(warnings.getByText(/contains scripts/)).toBeDefined();
    expect(warnings.getByText(/contains MCP configuration/)).toBeDefined();
    expect(view.posts()).toEqual([
      { url: `${API}/import`, method: "POST", body: { instanceId: instance.id, confirm: true } },
    ]);
    // Another import needs another confirmation.
    await waitFor(() => expect(confirmBox().checked).toBe(false));
    expect(button("Import to Library").disabled).toBe(true);
  });

  it("sends the optional display name and note trimmed", async () => {
    const view = renderWith(page, {
      ...instanceRoutes(instance),
      [IMPORT]: { status: 201, body: { ...importResult, warnings: [] } },
    });
    await screen.findByRole("form", { name: "Import to Library" });
    fireEvent.change(field("Display name (optional)"), { target: { value: "  Deployer " } });
    fireEvent.change(field("Note (optional)"), { target: { value: " first import " } });
    fireEvent.click(confirmBox());
    fireEvent.click(button("Import to Library"));
    await screen.findByRole("status");
    expect(view.posts().map((call) => call.body)).toEqual([
      {
        instanceId: instance.id,
        displayName: "Deployer",
        note: "first import",
        confirm: true,
      },
    ]);
    expect(screen.queryByRole("list", { name: "Import warnings" })).toBeNull();
    await waitFor(() => expect(field("Note (optional)").value).toBe(""));
  });

  describe("target skill", () => {
    const SKILLS = `GET ${API}/skills`;
    const target = () => screen.getByLabelText<HTMLSelectElement>("Target library skill");
    const optionLabels = () => [...target().options].map((option) => option.textContent);
    const hint = "Adds a new immutable revision to the selected skill";
    const routes: Routes = {
      ...instanceRoutes(instance),
      [SKILLS]: listOf([activeSummary, retiredSummary]),
      [IMPORT]: { status: 201, body: importResult },
    };

    it("offers a new skill first, then the active skills only", async () => {
      renderWith(page, routes);
      await screen.findByRole("option", { name: "Deploy Helper (deploy-helper)" });
      expect(optionLabels()).toEqual(["Create a new skill", "Deploy Helper (deploy-helper)"]);
      expect(target().value).toBe("");
    });

    it("tells skills of the same name and slug apart", async () => {
      const twin = { ...activeSummary, skillId: "99999999-twin" };
      const first = { ...activeSummary, skillId: "88888888-twin" };
      renderWith(page, { ...routes, [SKILLS]: listOf([first, twin]) });
      await screen.findByRole("option", { name: /99999999/ });
      expect(optionLabels().slice(1)).toEqual([
        "Deploy Helper (deploy-helper) · 88888888",
        "Deploy Helper (deploy-helper) · 99999999",
      ]);
    });

    it("adds a revision to the selected skill and ignores a typed display name", async () => {
      const view = renderWith(page, routes);
      await screen.findByRole("option", { name: "Deploy Helper (deploy-helper)" });
      expect(screen.queryByText(new RegExp(hint))).toBeNull();
      fireEvent.change(field("Display name (optional)"), { target: { value: "Ignored" } });
      fireEvent.change(target(), { target: { value: skill.skillId } });
      expect(screen.getByText(new RegExp(hint))).toBeDefined();
      expect(screen.queryByLabelText("Display name (optional)")).toBeNull();

      fireEvent.change(field("Note (optional)"), { target: { value: "upstream fix" } });
      fireEvent.click(confirmBox());
      fireEvent.click(button("Import to Library"));
      await screen.findByRole("status");
      expect(view.posts().map((call) => call.body)).toEqual([
        {
          instanceId: instance.id,
          skillId: skill.skillId,
          note: "upstream fix",
          confirm: true,
        },
      ]);
      // The next import starts over, and with a new skill as before.
      await waitFor(() => expect(target().value).toBe(""));
      expect(confirmBox().checked).toBe(false);
    });

    it("omits the skill when a new one is created", async () => {
      const view = renderWith(page, routes);
      await screen.findByRole("option", { name: "Deploy Helper (deploy-helper)" });
      fireEvent.change(target(), { target: { value: skill.skillId } });
      fireEvent.change(target(), { target: { value: "" } });
      fireEvent.click(confirmBox());
      fireEvent.click(button("Import to Library"));
      await screen.findByRole("status");
      expect(view.posts().map((call) => call.body)).toEqual([
        { instanceId: instance.id, confirm: true },
      ]);
    });

    it("asks again when the target changes after the confirmation", async () => {
      renderWith(page, routes);
      await screen.findByRole("option", { name: "Deploy Helper (deploy-helper)" });
      fireEvent.click(confirmBox());
      expect(button("Import to Library").disabled).toBe(false);
      fireEvent.change(target(), { target: { value: skill.skillId } });
      expect(confirmBox().checked).toBe(false);
      expect(button("Import to Library").disabled).toBe(true);
    });

    it("forgets a confirmed new skill when another target was selected since", async () => {
      let retired = false;
      const view = renderWith(page, {
        ...routes,
        [SKILLS]: () => listOf(retired ? [retiredSummary] : [activeSummary]),
      });
      await screen.findByRole("option", { name: "Deploy Helper (deploy-helper)" });
      fireEvent.click(confirmBox());
      expect(confirmBox().checked).toBe(true);
      fireEvent.change(target(), { target: { value: skill.skillId } });
      expect(confirmBox().checked).toBe(false);

      // Retired elsewhere, which puts the form back to what was confirmed at first.
      retired = true;
      await view.refresh();
      await waitFor(() => expect(optionLabels()).toEqual(["Create a new skill"]));
      expect(target().value).toBe("");
      expect(confirmBox().checked).toBe(false);
      expect(button("Import to Library").disabled).toBe(true);
      fireEvent.submit(screen.getByRole("form", { name: "Import to Library" }));
      expect(view.posts()).toEqual([]);
    });

    it("does not turn into a confirmed new skill when the selected one is retired", async () => {
      let retired = false;
      const view = renderWith(page, {
        ...routes,
        [SKILLS]: () => listOf(retired ? [retiredSummary] : [activeSummary]),
        [IMPORT]: () => {
          retired = true;
          return refuse(409, "skill-retired", "the skill is retired");
        },
      });
      await screen.findByRole("option", { name: "Deploy Helper (deploy-helper)" });
      fireEvent.change(target(), { target: { value: skill.skillId } });
      fireEvent.click(confirmBox());
      fireEvent.click(button("Import to Library"));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Could not import: the skill is retired",
      );
      await waitFor(() => expect(optionLabels()).toEqual(["Create a new skill"]));
      expect(confirmBox().checked).toBe(false);
      expect(button("Import to Library").disabled).toBe(true);
      expect(view.posts()).toHaveLength(1);
    });

    it.each([
      ["cannot be read", refuse(503, "catalog-unavailable", "catalog.db cannot be opened"), true],
      ["does not exist yet", listOf([], emptyHealth), false],
    ])("still creates a new skill when the catalog %s", async (_, reply, isExplained) => {
      const view = renderWith(page, { ...routes, [SKILLS]: reply });
      await screen.findByRole("form", { name: "Import to Library" });
      if (isExplained) {
        expect((await screen.findByText(/Existing skills could not be loaded/)).textContent).toBe(
          "Existing skills could not be loaded (catalog.db cannot be opened). You can still create a new skill.",
        );
      } else {
        await waitFor(() => expect(view.gets(`${API}/skills`)).toHaveLength(1));
        expect(screen.queryByText(/could not be loaded/)).toBeNull();
      }
      expect(optionLabels()).toEqual(["Create a new skill"]);
      fireEvent.click(confirmBox());
      fireEvent.click(button("Import to Library"));
      await screen.findByRole("status");
      expect(view.posts().map((call) => call.body)).toEqual([
        { instanceId: instance.id, confirm: true },
      ]);
    });
  });

  it("points to the settings when the permission is missing and keeps the form", async () => {
    renderWith(page, {
      ...instanceRoutes(instance),
      [IMPORT]: refuse(403, "permission-denied", "no grant allows read-content"),
    });
    await screen.findByRole("form", { name: "Import to Library" });
    fireEvent.change(field("Note (optional)"), { target: { value: "keep me" } });
    fireEvent.click(confirmBox());
    fireEvent.click(button("Import to Library"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not import: no grant allows read-content");
    expect(within(alert).getByRole("link").getAttribute("href")).toBe("#/settings");
    expect(field("Note (optional)").value).toBe("keep me");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    [422, "rejected-directory", "the package contains node_modules"],
    [409, "catalog-suspended", "the skill catalog is suspended"],
  ])("surfaces a %i %s refusal", async (status, code, message) => {
    renderWith(page, { ...instanceRoutes(instance), [IMPORT]: refuse(status, code, message) });
    await screen.findByRole("form", { name: "Import to Library" });
    fireEvent.click(confirmBox());
    fireEvent.click(button("Import to Library"));
    expect((await screen.findByRole("alert")).textContent).toBe(`Could not import: ${message}`);
  });

  it.each([
    ["symlink", "/shared/deploy-helper", /this instance is a symlink.*points to instead/],
    ["symlink", null, /this instance is a symlink.*cannot be resolved/],
    ["junction", "/shared/deploy-helper", /this instance is a junction/],
    ["file", "/shared/deploy-helper", /this instance is a file/],
    ["unknown", null, /this instance is of unknown type/],
  ] as const)("is disabled for a %s resolving to %s", async (linkType, resolvedPath, reason) => {
    renderWith(page, instanceRoutes({ ...instance, linkType, resolvedPath }));
    expect(await screen.findByText(reason)).toBeDefined();
    expect(button("Import to Library").disabled).toBe(true);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("escapes paths and refusals that try to disguise themselves", async () => {
    const lexicalPath = "/home/test/\u202elliks";
    renderWith(page, {
      ...instanceRoutes({ ...instance, lexicalPath, nestedSkillDirs: ["a\u2066b"] }),
      [IMPORT]: refuse(409, "instance-changed", `${lexicalPath} no longer exists`),
    });
    await screen.findByRole("form", { name: "Import to Library" });
    expect(screen.getByText("/home/test/\\u202elliks")).toBeDefined();
    expect(screen.getByText("a\\u2066b")).toBeDefined();
    fireEvent.click(confirmBox());
    fireEvent.click(button("Import to Library"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not import: /home/test/\\u202elliks no longer exists",
    );
    expect(document.body.textContent).not.toMatch(/[\u202e\u2066]/);
  });

  it("does not carry a confirmation over to another instance", async () => {
    const other: SkillInstanceDto = { ...instance, id: "instance-2", lexicalPath: "/other/skill" };
    const view = renderWith(page, { ...instanceRoutes(instance), ...instanceRoutes(other) });
    await screen.findByRole("form", { name: "Import to Library" });
    view.rerender(<InstancePage instanceId={other.id} />);
    await screen.findByText("/other/skill");
    // Both are cached now, so switching no longer passes through a loading state.
    fireEvent.click(confirmBox());
    expect(confirmBox().checked).toBe(true);
    view.rerender(page);
    expect(screen.queryByText("/other/skill")).toBeNull();
    expect(confirmBox().checked).toBe(false);
  });
});

describe("Library navigation", () => {
  const routes: Routes = {
    [`GET ${API}/skills`]: listOf([activeSummary]),
    [`GET ${API}/skills/skill%2F1`]: ok(skillDetail),
    [`GET ${API}/health`]: ok(health),
  };

  it("lists Library right after All Instances and opens it", async () => {
    window.location.hash = "#/library";
    renderWith(<App />, routes);
    expect(await screen.findByRole("heading", { name: "Library" })).toBeDefined();
    const nav = within(screen.getByRole("navigation", { name: "Main navigation" }));
    const links = nav.getAllByRole("link");
    const labels = links.map((link) => link.textContent);
    const index = labels.indexOf("Library");
    expect(labels[index - 1]).toBe("All Instances");
    expect(links[index]?.getAttribute("href")).toBe("#/library");
    expect(links[index]?.getAttribute("aria-current")).toBe("page");
    expect(screen.getByText("localhost only · read-only default")).toBeDefined();
    expect(screen.getByText("v0.3.0 · Apache-2.0")).toBeDefined();
  });

  it("follows a skill from the list to its detail page", async () => {
    window.location.hash = "#/library";
    renderWith(<App />, routes);
    const link = await screen.findByRole("link", { name: "Deploy Helper" });
    window.location.hash = link.getAttribute("href") ?? "";
    fireEvent(window, new HashChangeEvent("hashchange"));
    expect(await screen.findByRole("list", { name: "Revision history" })).toBeDefined();
    expect(
      within(screen.getByRole("navigation", { name: "Main navigation" }))
        .getByRole("link", { name: "Library" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });
});
