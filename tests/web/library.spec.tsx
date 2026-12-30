// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import type {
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
    expect(screen.queryByRole("textbox")).toBeNull();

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
    expect(drifted.getByText(/Do not overwrite them silently/)).toBeDefined();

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
