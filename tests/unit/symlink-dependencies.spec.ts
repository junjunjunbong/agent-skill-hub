import { describe, expect, it } from "vitest";
import {
  buildReverseDependencyIndex,
  type ReverseDependencyInput,
} from "../../src/core/identity/dependencies.js";
import type { SkillIssue, SkillIssueCode } from "../../src/shared/contracts/skills.js";

type Instance = ReverseDependencyInput["instances"][number];
type Observation = ReverseDependencyInput["observations"][number];
type Root = ReverseDependencyInput["roots"][number];

const HOME = "/Users/test";
const REAL = `${HOME}/.agents/skills/demo`;
const LINK = `${HOME}/.claude/skills/demo`;

function issue(code: SkillIssueCode): SkillIssue {
  return { code, severity: "warning", message: code };
}

function directory(id: string, lexicalPath: string, overrides: Partial<Instance> = {}): Instance {
  return {
    id,
    lexicalPath,
    resolvedPath: lexicalPath,
    linkType: "directory",
    symlinkTarget: null,
    issues: [],
    ...overrides,
  };
}

function link(
  id: string,
  lexicalPath: string,
  symlinkTarget: string | null,
  resolvedPath: string | null,
): Instance {
  return { id, lexicalPath, resolvedPath, linkType: "symlink", symlinkTarget, issues: [] };
}

function observe(instanceId: string, platformId: string): Observation {
  return { instanceId, platformId, rootId: "root" };
}

function root(overrides: Partial<Root> = {}): Root {
  const path = overrides.path ?? `${HOME}/.agents/skills`;
  return {
    rootId: "root",
    path,
    realPath: path,
    status: "exists-with-skills",
    scanned: true,
    issues: [],
    ...overrides,
  };
}

function index(input: Partial<ReverseDependencyInput>, assumeExternalDependentsPossible = false) {
  return buildReverseDependencyIndex(
    { os: "darwin", instances: [], observations: [], roots: [root()], ...input },
    { assumeExternalDependentsPossible },
  );
}

describe("reverse symlink dependencies", () => {
  const astra = {
    instances: [directory("real", REAL), link("link", LINK, REAL, REAL)],
    observations: [observe("real", "codex"), observe("link", "claude-code")],
  };

  it("reports a direct symlink and the platform that observes it", () => {
    expect(index(astra).dependentsOf("real")).toEqual({
      instanceId: "real",
      dependentInstanceIds: ["link"],
      dependentPaths: [LINK],
      directPlatformIds: ["codex"],
      indirectPlatformIds: ["claude-code"],
      allPlatformIds: ["claude-code", "codex"],
      unknownExternalDependents: false,
    });
  });

  it("does not report a link's target or sibling links as its dependents", () => {
    const dependencies = index({
      ...astra,
      instances: [...astra.instances, link("sibling", `${HOME}/.cursor/skills/demo`, REAL, REAL)],
    });
    expect(dependencies.dependentsOf("link").dependentInstanceIds).toEqual([]);
    expect(dependencies.dependentsOf("real").dependentInstanceIds).toEqual(["link", "sibling"]);
  });

  it("reaches the target and sibling links when a change is written through a link", () => {
    const source = `${HOME}/source/demo`;
    const dependencies = index({
      instances: [
        directory("real", source),
        link("a", REAL, source, source),
        link("b", LINK, source, source),
      ],
    });
    expect(dependencies.dependentsOf("a").dependentInstanceIds).toEqual([]);
    expect(dependencies.dependentsOf("a", { throughLinks: true }).dependentInstanceIds).toEqual([
      "b",
      "real",
    ]);
  });

  it("matches the resolved path when the raw target is unavailable", () => {
    const dependencies = index({
      instances: [directory("real", REAL), link("link", LINK, null, REAL)],
    });
    expect(dependencies.dependentsOf("real").dependentInstanceIds).toEqual(["link"]);
    expect(dependencies.dependentsOf("link").dependentInstanceIds).toEqual([]);
  });

  it.each([
    ["resolved", REAL],
    ["unresolved", null],
  ])("follows a transitive chain in one direction (%s)", (_label, resolved) => {
    const dependencies = index({
      instances: [
        directory("A", REAL),
        link("B", LINK, REAL, resolved),
        link("C", `${HOME}/.cursor/skills/demo`, LINK, resolved),
      ],
    });
    expect(dependencies.dependentsOf("A").dependentInstanceIds).toEqual(["B", "C"]);
    expect(dependencies.dependentsOf("B").dependentInstanceIds).toEqual(["C"]);
    expect(dependencies.dependentsOf("C").dependentInstanceIds).toEqual([]);
  });

  it("terminates on symlink cycles without reporting an instance as its own dependent", () => {
    const [a, b, c] = ["a", "b", "c"].map((name) => `${HOME}/.agents/skills/${name}`) as [
      string,
      string,
      string,
    ];
    const dependencies = index({
      instances: [link("A", a, b, null), link("B", b, a, null), link("C", c, c, null)],
    });
    expect(dependencies.dependentsOf("A").dependentInstanceIds).toEqual(["B"]);
    expect(dependencies.dependentsOf("B").dependentInstanceIds).toEqual(["A"]);
    expect(dependencies.dependentsOf("C").dependentInstanceIds).toEqual([]);
  });

  it("resolves relative targets against the link's own directory", () => {
    const dependencies = index({
      instances: [
        directory("real", REAL),
        link("link", LINK, "../../.agents/skills/demo", null),
        link("other", `${HOME}/.cursor/skills/demo`, "../../.agents/skills/demo-2", null),
      ],
    });
    expect(dependencies.dependentsOf("real").dependentInstanceIds).toEqual(["link"]);
  });

  it("includes links into a subdirectory but not into a sibling with the same prefix", () => {
    const dependencies = index({
      instances: [
        directory("A", REAL),
        link("B", LINK, `${REAL}/sub`, `${REAL}/sub`),
        link("raw", `${HOME}/.cursor/skills/demo`, `${REAL}/sub`, null),
        link("prefix", `${HOME}/.kiro/skills/demo`, `${REAL}-other`, `${REAL}-other`),
      ],
    });
    expect(dependencies.dependentsOf("A").dependentInstanceIds).toEqual(["B", "raw"]);
    expect(dependencies.dependentsOf("B").dependentInstanceIds).toEqual([]);
  });

  it("treats two paths to one physical directory as mutually dependent", () => {
    const dependencies = index({
      instances: [
        directory("real", REAL),
        directory("alias", `${HOME}/.codex/skills/demo`, { resolvedPath: REAL }),
      ],
    });
    expect(dependencies.dependentsOf("real").dependentInstanceIds).toEqual(["alias"]);
    expect(dependencies.dependentsOf("alias").dependentInstanceIds).toEqual(["real"]);
  });

  it("matches link targets spelled through a symlinked root", () => {
    const source = `${HOME}/source/demo`;
    const viaRealRoot = link("via-real-root", LINK, REAL, source);
    const instances = [link("entry", `${HOME}/.codex/skills/demo`, source, source), viaRealRoot];
    const realPath = `${HOME}/.agents/skills`;

    expect(
      index({
        instances,
        roots: [root({ path: `${HOME}/.codex/skills`, realPath })],
      }).dependentsOf("entry").dependentInstanceIds,
    ).toEqual(["via-real-root"]);

    // The merged-away spelling survives only on the observation.
    expect(
      index({
        instances: [
          link("entry", REAL, source, source),
          link("via-alias", LINK, `${HOME}/.codex/skills/demo`, source),
        ],
        observations: [{ ...observe("entry", "codex"), rootLexicalPath: `${HOME}/.codex/skills` }],
        roots: [root({ path: realPath, realPath })],
      }).dependentsOf("entry").dependentInstanceIds,
    ).toEqual(["via-alias"]);
  });

  it("normalizes case and separators on Windows", () => {
    const windowsRoot = root({ path: "C:\\Users\\Test\\.agents\\skills" });
    const dependencies = index({
      os: "win32",
      roots: [windowsRoot],
      instances: [
        directory("real", "C:\\Users\\Test\\.agents\\skills\\Demo"),
        {
          ...link("junction", "C:\\Users\\Test\\.claude\\skills\\demo", null, null),
          linkType: "junction",
          resolvedPath: "c:/users/test/.AGENTS/skills/demo",
        },
        link(
          "relative",
          "C:\\Users\\Test\\.cursor\\skills\\demo",
          "..\\..\\.Agents/skills/DEMO",
          null,
        ),
        link("other-drive", "D:\\skills\\demo", "D:\\.agents\\skills\\demo", null),
      ],
    });
    expect(dependencies.dependentsOf("real").dependentInstanceIds).toEqual([
      "junction",
      "relative",
    ]);
    expect(dependencies.dependentsOf("junction").dependentInstanceIds).toEqual([]);
  });

  it("combines selections without listing selected instances as dependents", () => {
    const dependencies = index({
      instances: [...astra.instances, link("chain", `${HOME}/.cursor/skills/demo`, LINK, REAL)],
      observations: [...astra.observations, observe("chain", "cursor"), observe("chain", "codex")],
    });
    expect(dependencies.impactOf(["real", "link"])).toEqual({
      instanceIds: ["link", "real"],
      dependentInstanceIds: ["chain"],
      dependentPaths: [`${HOME}/.cursor/skills/demo`],
      directPlatformIds: ["claude-code", "codex"],
      indirectPlatformIds: ["codex", "cursor"],
      allPlatformIds: ["claude-code", "codex", "cursor"],
      unknownExternalDependents: false,
    });
    expect(dependencies.impactOf([]).dependentInstanceIds).toEqual([]);
  });

  it("rejects ids missing from the snapshot instead of reporting no dependents", () => {
    expect(() => index(astra).dependentsOf("stale")).toThrow("unknown instance");
  });
});

describe("unknown external boundaries", () => {
  it("stays false for scanned, missing, and user-disabled roots", () => {
    const dependencies = index({
      instances: [directory("real", REAL, { issues: [issue("missing-name")] })],
      roots: [
        root({ issues: [issue("shared-root-mutation-risk")] }),
        root({ rootId: "missing", status: "missing", scanned: false, realPath: null }),
        root({ rootId: "disabled", status: "user-disabled", scanned: false }),
      ],
    });
    expect(dependencies.hasUnknownExternalBoundaries).toBe(false);
    expect(dependencies.dependentsOf("real").unknownExternalDependents).toBe(false);
  });

  it.each<[string, Partial<Root>]>([
    ["external-symlink root", { status: "external-symlink", scanned: false }],
    ["permission-denied root", { status: "permission-denied", scanned: false }],
    ["otherwise unscanned root", { status: "exists-with-skills", scanned: false }],
    ["depth-capped root", { issues: [issue("scan-depth-exceeded")] }],
    ["unresolvable root", { issues: [issue("unreadable-path")] }],
  ])("is true for a %s", (_label, overrides) => {
    const dependencies = index({
      instances: [directory("real", REAL)],
      roots: [root(), root({ rootId: "other", ...overrides })],
    });
    expect(dependencies.hasUnknownExternalBoundaries).toBe(true);
    expect(dependencies.dependentsOf("real").unknownExternalDependents).toBe(true);
    expect(dependencies.impactOf(["real"]).unknownExternalDependents).toBe(true);
  });

  it.each<SkillIssueCode>(["external-symlink-target", "path-escape", "unreadable-path"])(
    "is true when an instance reports %s",
    (code) => {
      const instances = [directory("real", REAL, { issues: [issue(code)] })];
      expect(index({ instances }).hasUnknownExternalBoundaries).toBe(true);
    },
  );

  it("honors the caller's assumption", () => {
    expect(index({}, true).hasUnknownExternalBoundaries).toBe(true);
  });
});
