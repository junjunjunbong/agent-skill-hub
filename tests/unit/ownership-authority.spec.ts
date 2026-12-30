import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyObservationOwnership,
  classifyOwnership,
  detectHubManagedMarker,
  HUB_MANAGED_MARKER,
  type OwnershipClassification,
  type OwnershipInput,
} from "../../src/core/policy/ownership.js";
import {
  checkOperationAllowed,
  DEFAULT_PERMISSION_POLICY,
  hasPermission,
  PermissionPolicyStore,
  type OperationAuthorityParams,
  type PermissionGrant,
  type PermissionPolicy,
} from "../../src/core/policy/permissions.js";
import type { OperationPermission } from "../../src/shared/contracts/operations.js";
import type { SkillIssue, SkillIssueCode } from "../../src/shared/contracts/skills.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";

const NON_READ_PERMISSIONS: OperationPermission[] = [
  "export-content",
  "install-managed",
  "update-managed",
  "unlink-owned",
  "archive-owned",
  "restore-owned",
];

function issue(code: SkillIssueCode): SkillIssue {
  return { code, severity: "error", message: code };
}

/** A plain, verified-writable user skill unless overridden. */
function classify(over: Partial<OwnershipInput> = {}): OwnershipClassification {
  const lexicalPath = over.lexicalPath ?? "/home/u/.claude/skills/demo";
  return classifyOwnership({
    lexicalPath,
    resolvedPath: lexicalPath,
    scope: "global",
    linkType: "directory",
    sourceKinds: ["native"],
    issues: [],
    os: "linux",
    fsWritable: true,
    ...over,
  });
}

describe("classifyOwnership", () => {
  it("reports a verified-writable user directory as local-unmanaged and writable", () => {
    expect(classify()).toEqual({
      ownership: "local-unmanaged",
      writeAuthority: "writable",
      readOnly: false,
      reasons: [],
    });
  });

  it.each<[string, Partial<OwnershipInput>]>([
    ["plugin scope", { scope: "plugin" }],
    ["plugin source kind", { sourceKinds: ["native", "plugin"] }],
    ["marketplace root", { lexicalPath: "/home/u/.workbuddy/skills-marketplace/skills/demo" }],
    ["plugins directory", { lexicalPath: "/home/u/.claude/plugins/cache/x/skills/demo" }],
    ["plugin-cache directory", { lexicalPath: "/home/u/.tool/plugin-cache/demo" }],
    ["link into a plugin cache", { resolvedPath: "/home/u/.claude/plugins/x/skills/demo" }],
    [
      "windows separators",
      { os: "win32", lexicalPath: "C:\\Users\\u\\.claude\\Plugins\\x\\skills\\demo" },
    ],
  ])("protects plugin-managed sources despite writable mode bits: %s", (_label, over) => {
    expect(classify(over)).toEqual({
      ownership: "plugin-managed",
      writeAuthority: "protected",
      readOnly: true,
      reasons: ["plugin-managed-source"],
    });
  });

  it("does not mistake a user skill merely named like a plugin cache for one", () => {
    expect(classify({ lexicalPath: "/home/u/.claude/skills/marketplace" }).ownership).toBe(
      "local-unmanaged",
    );
    expect(classify({ lexicalPath: "/home/u/.claude/skills/my-plugins/a" }).ownership).toBe(
      "local-unmanaged",
    );
  });

  it.each<[string, Partial<OwnershipInput>]>([
    ["/usr", { lexicalPath: "/usr/share/agent/skills/demo" }],
    ["/opt", { lexicalPath: "/opt/agent/skills/demo" }],
    ["/System", { os: "darwin", lexicalPath: "/System/Library/skills/demo" }],
    ["/Library", { os: "darwin", lexicalPath: "/Library/Agent/skills/demo" }],
    ["Program Files", { os: "win32", lexicalPath: "C:\\Program Files\\Agent\\skills\\demo" }],
    ["Program Files (x86)", { os: "win32", lexicalPath: "d:/program files (x86)/a/demo" }],
    [
      "builtin hint",
      { lexicalPath: "/home/u/.tool/builtin/demo", vendorPathHints: ["/home/u/.tool/builtin"] },
    ],
  ])("protects system paths: %s", (_label, over) => {
    expect(classify(over)).toEqual({
      ownership: "system-builtin",
      writeAuthority: "protected",
      readOnly: true,
      reasons: ["system-builtin-path"],
    });
  });

  it("does not treat the user's own Library or look-alike prefixes as system paths", () => {
    for (const lexicalPath of [
      "/Users/u/Library/Application Support/tool/skills/demo",
      "/usrdata/skills/demo",
      "/home/u/opt/skills/demo",
    ]) {
      expect(classify({ os: "darwin", lexicalPath }).ownership).toBe("local-unmanaged");
    }
  });

  it.each<[string, Partial<OwnershipInput>]>([
    ["codex bundled skills", { lexicalPath: "/home/u/.codex/skills/.system/demo" }],
    ["shared root behind a codex link", { lexicalPath: "/home/u/.agents/skills/.system/demo" }],
    [
      "absolute hint",
      { lexicalPath: "/home/u/.tool/bundled/demo", vendorPathHints: ["/home/u/.tool/bundled"] },
    ],
    [
      "relative hint",
      { lexicalPath: "/home/u/.tool/bundled/demo", vendorPathHints: [".tool/bundled"] },
    ],
    [
      "home template hint",
      { lexicalPath: "/home/u/.tool/bundled/demo", vendorPathHints: ["$HOME/.tool/bundled"] },
    ],
  ])("protects vendor-managed sources: %s", (_label, over) => {
    expect(classify(over)).toEqual({
      ownership: "vendor-managed",
      writeAuthority: "protected",
      readOnly: true,
      reasons: ["vendor-managed-source"],
    });
  });

  it("matches vendor hints on whole segments and ignores empty ones", () => {
    const over = { lexicalPath: "/home/u/.tool/bundled-mine/demo" };
    for (const hint of ["/home/u/.tool/bundled", ".tool/bundled", "", "/"]) {
      expect(classify({ ...over, vendorPathHints: [hint] }).ownership).toBe("local-unmanaged");
    }
  });

  it.each<SkillIssueCode>(["external-symlink-target", "path-escape"])(
    "protects entries carrying %s, even with a hub marker",
    (code) => {
      expect(classify({ issues: [issue(code)], hasHubManagedMarker: true })).toEqual({
        ownership: "unknown",
        writeAuthority: "protected",
        readOnly: true,
        reasons: ["outside-approved-boundary"],
      });
    },
  );

  it("marks unreadable paths read-only", () => {
    expect(classify({ issues: [issue("unreadable-path")] })).toEqual({
      ownership: "unknown",
      writeAuthority: "read-only",
      readOnly: true,
      reasons: ["unreadable-path"],
    });
  });

  it("marks a read-only filesystem location read-only", () => {
    expect(classify({ fsWritable: false })).toEqual({
      ownership: "local-unmanaged",
      writeAuthority: "read-only",
      readOnly: true,
      reasons: ["filesystem-readonly"],
    });
  });

  it("recognizes hub-managed directories without letting the marker beat the filesystem", () => {
    expect(classify({ hasHubManagedMarker: true })).toEqual({
      ownership: "hub-managed",
      writeAuthority: "writable",
      readOnly: false,
      reasons: [],
    });
    expect(classify({ hasHubManagedMarker: true, fsWritable: false })).toEqual({
      ownership: "hub-managed",
      writeAuthority: "read-only",
      readOnly: true,
      reasons: ["filesystem-readonly"],
    });
    expect(
      classify({ hasHubManagedMarker: true, lexicalPath: "/home/u/.x/plugins/demo" }).ownership,
    ).toBe("plugin-managed");
  });

  it.each([undefined, null])("never claims writability when it is unknown (%s)", (fsWritable) => {
    expect(classify({ fsWritable })).toEqual({
      ownership: "unknown",
      writeAuthority: "read-only",
      readOnly: false,
      reasons: ["writability-unverified"],
    });
    expect(classify({ fsWritable, hasHubManagedMarker: true }).writeAuthority).toBe("read-only");
  });

  it("does not trust a writable signal without a resolved target", () => {
    const broken = classify({ resolvedPath: null, linkType: "symlink" });
    expect(broken.writeAuthority).toBe("read-only");
    expect(broken.readOnly).toBe(false);
  });

  it("keeps every applicable reason", () => {
    expect(classify({ scope: "plugin", fsWritable: false }).reasons).toEqual([
      "plugin-managed-source",
      "filesystem-readonly",
    ]);
  });
});

describe("classifyObservationOwnership", () => {
  it("inherits the instance classification on ordinary routes", () => {
    const readOnly = classify({ fsWritable: false });
    expect(classifyObservationOwnership("shared", readOnly)).toEqual(readOnly);
    expect(classifyObservationOwnership("native", classify())).toEqual(classify());
  });

  it("protects a plugin route onto an otherwise writable instance", () => {
    expect(classifyObservationOwnership("plugin", classify())).toEqual({
      ownership: "plugin-managed",
      writeAuthority: "protected",
      readOnly: true,
      reasons: ["plugin-managed-source"],
    });
  });
});

describe("permission policy", () => {
  const HOME = "/home/u";
  const ROOT = "/home/u/.claude/skills";
  const TARGET = "/home/u/.claude/skills/demo";

  function grant(realPath: string, permissions: OperationPermission[]): PermissionGrant {
    return {
      id: `grant:${realPath}`,
      rootPath: realPath,
      realPath,
      permissions,
      grantedAt: "2026-12-30T00:00:00.000Z",
    };
  }

  function policy(...grants: PermissionGrant[]): PermissionPolicy {
    return { schemaVersion: 1, policyVersion: 1, grants };
  }

  function check(over: Partial<OperationAuthorityParams> = {}) {
    return checkOperationAllowed({
      policy: policy(grant(ROOT, NON_READ_PERMISSIONS)),
      permission: "archive-owned",
      targetRealPath: TARGET,
      os: "linux",
      homeRealPath: HOME,
      classification: classify(),
      linkType: "directory",
      parentDirWritable: true,
      ...over,
    });
  }

  it("never widens $HOME read access into export or any mutation", () => {
    const homeRead = policy(grant(HOME, ["scan", "read-content"]));
    for (const candidate of [DEFAULT_PERMISSION_POLICY, homeRead]) {
      const opts = { homeRealPath: HOME };
      expect(hasPermission(candidate, TARGET, "scan", "linux", opts)).toBe(true);
      expect(hasPermission(candidate, TARGET, "read-content", "linux", opts)).toBe(true);
      for (const permission of NON_READ_PERMISSIONS) {
        expect(hasPermission(candidate, TARGET, permission, "linux", opts)).toBe(false);
        expect(check({ policy: candidate, permission }).blockers).toContain(
          "permission-not-granted",
        );
      }
    }
  });

  it("ignores export and mutation grants on home, its ancestors and filesystem roots", () => {
    for (const broad of [HOME, "/home", "/"]) {
      const broadPolicy = policy(grant(broad, NON_READ_PERMISSIONS));
      for (const permission of NON_READ_PERMISSIONS) {
        expect(
          hasPermission(broadPolicy, TARGET, permission, "linux", { homeRealPath: HOME }),
        ).toBe(false);
      }
    }
  });

  it("grants exactly the listed permissions, exactly inside the granted real path", () => {
    const narrow = policy(grant(ROOT, ["archive-owned"]));
    expect(hasPermission(narrow, TARGET, "archive-owned", "linux")).toBe(true);
    expect(hasPermission(narrow, TARGET, "restore-owned", "linux")).toBe(false);
    expect(hasPermission(narrow, TARGET, "scan", "linux")).toBe(false);
    for (const outside of [
      "/home/u/.claude/skills-other/demo",
      "/home/u/.claude",
      "/home/u/.claude/skills/../secrets",
      "/home/u/.claude/skills/x/../demo",
      ".claude/skills/demo",
      "/home/u/.claude/skills/demo\0",
      " ",
      "",
    ]) {
      expect(hasPermission(narrow, outside, "archive-owned", "linux")).toBe(false);
    }
  });

  it("matches the granted real path, not the lexical root path", () => {
    const aliased = policy({ ...grant("/data/skills", ["archive-owned"]), rootPath: ROOT });
    expect(hasPermission(aliased, TARGET, "archive-owned", "linux")).toBe(false);
    expect(hasPermission(aliased, "/data/skills/demo", "archive-owned", "linux")).toBe(true);
  });

  it("handles Windows paths case-insensitively and rejects drive-less ones", () => {
    const win = policy(grant("C:\\Users\\u\\.claude\\skills", ["archive-owned"]));
    expect(hasPermission(win, "c:/users/U/.claude/skills/demo", "archive-owned", "win32")).toBe(
      true,
    );
    expect(hasPermission(win, "\\Users\\u\\.claude\\skills\\demo", "archive-owned", "win32")).toBe(
      false,
    );
  });

  it("allows granted operations on a verified-writable unmanaged skill", () => {
    expect(check()).toEqual({ allowed: true, blockers: [] });
    expect(check({ permission: "export-content" }).allowed).toBe(true);
  });

  it.each<[string, OwnershipClassification]>([
    ["plugin-managed", classify({ scope: "plugin" })],
    ["vendor-managed", classify({ lexicalPath: "/home/u/.codex/skills/.system/demo" })],
    ["system-builtin", classify({ lexicalPath: "/usr/share/skills/demo" })],
    ["external target", classify({ issues: [issue("external-symlink-target")] })],
    // An inconsistent caller must not be able to talk its way past ownership.
    ["forged writable plugin", { ...classify(), ownership: "plugin-managed" }],
  ])("refuses every mutation on %s despite a full grant", (_label, classification) => {
    for (const permission of NON_READ_PERMISSIONS.filter((p) => p !== "export-content")) {
      for (const linkType of ["directory", "symlink"] as const) {
        expect(check({ permission, classification, linkType })).toEqual({
          allowed: false,
          blockers: ["protected-source"],
        });
      }
    }
  });

  it("refuses mutations on read-only and unverified directories", () => {
    expect(check({ classification: classify({ fsWritable: false }) }).blockers).toEqual([
      "read-only-source",
    ]);
    expect(check({ classification: classify({ fsWritable: null }) }).blockers).toEqual([
      "write-authority-unverified",
    ]);
  });

  it("requires a verified-writable parent directory to move an entry", () => {
    expect(check({ parentDirWritable: false }).blockers).toEqual(["parent-directory-read-only"]);
    expect(check({ parentDirWritable: null }).blockers).toEqual(["parent-directory-unverified"]);
  });

  it("allows cleaning up a broken link based on its parent directory alone", () => {
    const broken = {
      permission: "unlink-owned",
      linkType: "symlink",
      classification: classify({
        resolvedPath: null,
        fsWritable: null,
        linkType: "symlink",
        issues: [issue("broken-symlink")],
      }),
    } as const;
    expect(check(broken)).toEqual({ allowed: true, blockers: [] });
    expect(check({ ...broken, parentDirWritable: null }).allowed).toBe(false);
    expect(check({ ...broken, policy: DEFAULT_PERMISSION_POLICY }).allowed).toBe(false);
  });

  it("never unlinks a real directory and only updates hub-managed ones", () => {
    expect(check({ permission: "unlink-owned" }).blockers).toEqual(["not-a-link"]);
    expect(check({ permission: "update-managed" }).blockers).toEqual(["not-hub-managed"]);
    expect(
      check({
        permission: "update-managed",
        classification: classify({ hasHubManagedMarker: true }),
      }).allowed,
    ).toBe(true);
  });

  it("lists external entries but never reads or exports their content", () => {
    const classification = classify({ issues: [issue("external-symlink-target")] });
    expect(check({ permission: "scan", classification }).allowed).toBe(true);
    expect(check({ permission: "read-content", classification }).blockers).toEqual([
      "content-not-readable",
    ]);
    expect(check({ permission: "export-content", classification }).blockers).toEqual([
      "content-not-readable",
    ]);
  });
});

describe("filesystem-backed policy helpers", () => {
  const homes: TmpHome[] = [];

  afterEach(async () => {
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function newHome(): Promise<string> {
    const home = await makeTmpHome();
    homes.push(home);
    return home.homeDir;
  }

  it("detects the hub marker only as a regular file", async () => {
    const dir = await makeDir(await newHome(), "skill");
    expect(await detectHubManagedMarker(dir)).toBe(false);
    await fs.mkdir(path.join(dir, HUB_MANAGED_MARKER));
    expect(await detectHubManagedMarker(dir)).toBe(false);
    await fs.rmdir(path.join(dir, HUB_MANAGED_MARKER));
    await fs.writeFile(path.join(dir, HUB_MANAGED_MARKER), "{}");
    expect(await detectHubManagedMarker(dir)).toBe(true);
    expect(await detectHubManagedMarker(path.join(dir, "missing"))).toBe(false);
  });

  it("round-trips the policy file and starts out granting nothing", async () => {
    const file = path.join(await newHome(), ".agent-skill-hub", "permissions.json");
    const store = new PermissionPolicyStore(file);
    expect(await store.load()).toEqual({
      policy: DEFAULT_PERMISSION_POLICY,
      recoveredFromCorruption: false,
    });

    const policy: PermissionPolicy = {
      schemaVersion: 1,
      policyVersion: 3,
      grants: [
        {
          id: "g1",
          rootPath: "/home/u/.claude/skills",
          realPath: "/home/u/.claude/skills",
          permissions: ["archive-owned"],
          grantedAt: "2026-12-30T00:00:00.000Z",
          note: "cleanup",
        },
      ],
    };
    await store.save(policy);
    expect((await store.load()).policy).toEqual(policy);
    expect(await fs.readdir(path.dirname(file))).toEqual(["permissions.json"]);
    if (isPosix) {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("drops every grant and keeps a backup when the file is invalid", async () => {
    const file = path.join(await newHome(), "permissions.json");
    await fs.writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        policyVersion: 1,
        grants: [
          { id: "g", rootPath: "/a", realPath: "/a", permissions: ["root"], grantedAt: "now" },
        ],
      }),
    );
    expect(await new PermissionPolicyStore(file).load()).toEqual({
      policy: DEFAULT_PERMISSION_POLICY,
      recoveredFromCorruption: true,
    });
    const left = await fs.readdir(path.dirname(file));
    expect(left.filter((name) => name.includes(".corrupt-"))).toHaveLength(1);
  });
});
