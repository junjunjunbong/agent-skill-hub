import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyObservationOwnership,
  classifyOwnership,
  detectHubManagedMarker,
  HUB_MANAGED_MARKER,
  type OwnershipClassification,
  type OwnershipInput,
} from "../../src/core/policy/ownership.js";
import {
  ALL_OPERATION_PERMISSIONS,
  checkOperationAllowed,
  DEFAULT_PERMISSION_POLICY,
  DEFAULT_READ_PERMISSIONS,
  hasPermission,
  isValidOperationPermission,
  PermissionPolicyError,
  PermissionPolicyStore,
  type OperationAuthorityParams,
  type PermissionGrant,
  type PermissionPolicy,
  type PermissionPolicyErrorCode,
  type PermissionPolicyStoreOptions,
} from "../../src/core/policy/permissions.js";
import { FileLockTimeoutError, withFileLock } from "../../src/core/storage/atomic.js";
import type { OperationPermission } from "../../src/shared/contracts/operations.js";
import type { SkillIssue, SkillIssueCode } from "../../src/shared/contracts/skills.js";
import { toSupportedOs } from "../../src/shared/os.js";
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

describe("classifyOwnership with catalog verification", () => {
  const FAKE_REASON = "fake-or-untracked-hub-marker";

  it.each([undefined, false, true])(
    "takes a verified DB record as proof whatever the marker says (%s)",
    (hasHubManagedMarker) => {
      expect(classify({ hubManagedVerified: true, hasHubManagedMarker })).toEqual({
        ownership: "hub-managed",
        writeAuthority: "writable",
        readOnly: false,
        reasons: [],
      });
    },
  );

  it("never lets a verified record raise write authority", () => {
    expect(classify({ hubManagedVerified: true, fsWritable: false })).toEqual({
      ownership: "hub-managed",
      writeAuthority: "read-only",
      readOnly: true,
      reasons: ["filesystem-readonly"],
    });
    expect(classify({ hubManagedVerified: true, fsWritable: null })).toEqual({
      ownership: "hub-managed",
      writeAuthority: "read-only",
      readOnly: false,
      reasons: ["writability-unverified"],
    });
  });

  it("downgrades an unbacked marker without making the directory read-only", () => {
    const fake = { hubManagedVerified: false, hasHubManagedMarker: true };
    expect(classify(fake)).toEqual({
      ownership: "local-unmanaged",
      writeAuthority: "writable",
      readOnly: false,
      reasons: [FAKE_REASON],
    });
    expect(classify({ ...fake, fsWritable: false })).toEqual({
      ownership: "local-unmanaged",
      writeAuthority: "read-only",
      readOnly: true,
      reasons: ["filesystem-readonly", FAKE_REASON],
    });
    expect(classify({ ...fake, fsWritable: null })).toEqual({
      ownership: "unknown",
      writeAuthority: "read-only",
      readOnly: false,
      reasons: ["writability-unverified", FAKE_REASON],
    });
  });

  it("neither believes nor denies a marker the catalog could not be asked about", () => {
    const unasked = { hubManagedVerified: null, hasHubManagedMarker: true };
    expect(classify(unasked)).toEqual({
      ownership: "unknown",
      writeAuthority: "writable",
      readOnly: false,
      reasons: ["hub-marker-unverified"],
    });
    expect(classify({ hubManagedVerified: null })).toEqual(classify());
    // A protected source stays one, whoever wrote a marker into it.
    const plugin = { ...unasked, scope: "plugin" } as const;
    expect(classify(plugin)).toEqual(classify({ scope: "plugin" }));
  });

  it.each([undefined, false])("reports nothing fake without a marker (%s)", (marker) => {
    expect(classify({ hubManagedVerified: false, hasHubManagedMarker: marker })).toEqual(
      classify(),
    );
  });

  it.each<[SkillIssueCode, string, OwnershipClassification["writeAuthority"]]>([
    ["external-symlink-target", "outside-approved-boundary", "protected"],
    ["path-escape", "outside-approved-boundary", "protected"],
    ["unreadable-path", "unreadable-path", "read-only"],
  ])("keeps %s unknown, but still names an unbacked marker", (code, reason, writeAuthority) => {
    const base = { issues: [issue(code)], hasHubManagedMarker: true };
    const expected = { ownership: "unknown", writeAuthority, readOnly: true };
    expect(classify({ ...base, hubManagedVerified: false })).toEqual({
      ...expected,
      reasons: [reason, FAKE_REASON],
    });
    expect(classify({ ...base, hubManagedVerified: true })).toEqual({
      ...expected,
      reasons: [reason],
    });
  });

  it.each<[string, Partial<OwnershipInput>, string]>([
    ["plugin-managed", { scope: "plugin" }, "plugin-managed-source"],
    [
      "plugin-managed",
      { lexicalPath: "/home/u/.claude/plugins/x/skills/demo" },
      "plugin-managed-source",
    ],
    [
      "vendor-managed",
      { lexicalPath: "/home/u/.codex/skills/.system/demo" },
      "vendor-managed-source",
    ],
    ["system-builtin", { lexicalPath: "/usr/share/agent/skills/demo" }, "system-builtin-path"],
  ])("keeps %s sources protected whatever DB and marker say", (ownership, over, reason) => {
    for (const hubManagedVerified of [undefined, false, true]) {
      for (const hasHubManagedMarker of [false, true]) {
        expect(classify({ ...over, hubManagedVerified, hasHubManagedMarker })).toEqual({
          ownership,
          writeAuthority: "protected",
          readOnly: true,
          reasons: [reason],
        });
      }
    }
  });

  it("still trusts the marker for callers without a catalog", () => {
    expect(classify({ hubManagedVerified: undefined, hasHubManagedMarker: true })).toEqual({
      ownership: "hub-managed",
      writeAuthority: "writable",
      readOnly: false,
      reasons: [],
    });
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

describe("PermissionPolicyStore changes", () => {
  const HOST_OS = toSupportedOs(process.platform);
  const homes: TmpHome[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const home of homes.splice(0)) {
      await home.cleanup();
    }
  });

  async function setUp() {
    const home = await makeTmpHome();
    homes.push(home);
    const { homeDir } = home;
    const file = path.join(homeDir, ".agent-skill-hub", "permissions.json");
    /** Several stores on one file act like several processes. */
    const newStore = (over: PermissionPolicyStoreOptions = {}) =>
      new PermissionPolicyStore(file, { homeDir, os: HOST_OS, ...over });
    return { homeDir, file, newStore, store: newStore(), root: await makeDir(homeDir, "skills") };
  }

  async function expectCode(
    promise: Promise<unknown>,
    code: PermissionPolicyErrorCode,
  ): Promise<void> {
    const error: unknown = await promise.then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(PermissionPolicyError);
    expect((error as PermissionPolicyError).code).toBe(code);
  }

  it("lists every permission and recognizes nothing else", () => {
    expect([...ALL_OPERATION_PERMISSIONS].sort()).toEqual(
      [...DEFAULT_READ_PERMISSIONS, ...NON_READ_PERMISSIONS].sort(),
    );
    expect(ALL_OPERATION_PERMISSIONS.every(isValidOperationPermission)).toBe(true);
    for (const value of ["", "root", "Scan", "toString", "__proto__"]) {
      expect(isValidOperationPermission(value), value).toBe(false);
    }
  });

  it("grants, persists and revokes, with a new policy version each time", async () => {
    const { homeDir, file, store, newStore, root } = await setUp();
    const { policyVersion, grant } = await store.grant({
      rootPath: `  ${root}  `,
      permissions: ["restore-owned", "archive-owned", "restore-owned"],
      note: "  cleanup  ",
    });
    expect(policyVersion).toBe(1);
    expect(grant).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      rootPath: root,
      realPath: root,
      permissions: ["archive-owned", "restore-owned"],
      grantedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      note: "cleanup",
    });
    expect(await newStore().load()).toEqual({
      policy: { schemaVersion: 1, policyVersion: 1, grants: [grant] },
      recoveredFromCorruption: false,
    });
    const { policy } = await store.load();
    const demo = path.join(root, "demo");
    const opts = { homeRealPath: homeDir };
    expect(hasPermission(policy, demo, "archive-owned", HOST_OS, opts)).toBe(true);
    expect(hasPermission(policy, demo, "unlink-owned", HOST_OS, opts)).toBe(false);
    expect(await fs.readdir(path.dirname(file))).toEqual(["permissions.json"]);
    if (isPosix) {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }

    // Another store stands in for another process.
    expect(await newStore().revoke(grant.id)).toEqual({ policyVersion: 2, removed: grant });
    expect((await store.load()).policy).toEqual({
      schemaVersion: 1,
      policyVersion: 2,
      grants: [],
    });
    await expectCode(store.revoke(grant.id), "not-found");
    expect((await store.load()).policy.policyVersion).toBe(2);
    if (isPosix) {
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("leaves out a blank note", async () => {
    const { store, root } = await setUp();
    const { grant } = await store.grant({ rootPath: root, permissions: ["scan"], note: "  " });
    expect(grant).not.toHaveProperty("note");
  });

  it("refuses unusable paths and permissions without writing anything", async () => {
    const { homeDir, file, store, root } = await setUp();
    const notADirectory = path.join(homeDir, "file.txt");
    await fs.writeFile(notADirectory, "x", "utf8");
    const paths: [rootPath: string, code: PermissionPolicyErrorCode][] = [
      ["", "invalid-path"],
      ["   ", "invalid-path"],
      [`${root}\0`, "invalid-path"],
      [`${root}${path.sep}..${path.sep}skills`, "invalid-path"],
      ["skills", "not-absolute"],
      ["~/skills", "not-absolute"],
      ["../skills", "not-absolute"],
      [path.join(homeDir, "missing"), "path-not-found"],
      [notADirectory, "not-a-directory"],
    ];
    for (const [rootPath, code] of paths) {
      await expectCode(store.grant({ rootPath, permissions: ["archive-owned"] }), code);
    }
    for (const permissions of [[], ["root"], ["archive-owned", "toString"]]) {
      await expectCode(
        store.grant({ rootPath: root, permissions: permissions as OperationPermission[] }),
        "invalid-permissions",
      );
    }
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refuses everything but reading on home, its ancestors and filesystem roots", async () => {
    const { homeDir, file, store } = await setUp();
    const broad = [homeDir, path.dirname(homeDir), path.parse(homeDir).root];
    for (const rootPath of broad) {
      for (const permission of NON_READ_PERMISSIONS) {
        await expectCode(
          store.grant({ rootPath, permissions: ["scan", permission] }),
          "root-too-broad",
        );
      }
    }
    if (isPosix) {
      // Judged by where a link leads, not by where it is.
      const alias = path.join(homeDir, "alias");
      await fs.symlink(homeDir, alias);
      await expectCode(
        store.grant({ rootPath: alias, permissions: ["archive-owned"] }),
        "root-too-broad",
      );
    }
    await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    const { grant } = await store.grant({
      rootPath: homeDir,
      permissions: [...DEFAULT_READ_PERMISSIONS],
    });
    expect(grant.realPath).toBe(homeDir);
  });

  it("takes the home directory from the call, the store or the user, in this order", async () => {
    const { homeDir, file, newStore, root } = await setUp();
    const permissions = ["archive-owned"] as const;
    await expectCode(
      newStore().grant({ rootPath: root, permissions, homeDir: root }),
      "root-too-broad",
    );
    await expectCode(
      newStore({ homeDir: root }).grant({ rootPath: root, permissions }),
      "root-too-broad",
    );
    await expectCode(
      new PermissionPolicyStore(file).grant({ rootPath: os.homedir(), permissions }),
      "root-too-broad",
    );
    // The temporary home is not the home of the user running the tests.
    const { policyVersion } = await new PermissionPolicyStore(file).grant({
      rootPath: homeDir,
      permissions,
    });
    expect(policyVersion).toBe(1);
  });

  it("refuses a second grant for the same real directory until the first is revoked", async () => {
    const { homeDir, store, root } = await setUp();
    const { grant } = await store.grant({ rootPath: root, permissions: ["archive-owned"] });
    const sameRoot = [root, `${root}${path.sep}`];
    if (isPosix) {
      const alias = path.join(homeDir, "alias");
      await fs.symlink(root, alias);
      sameRoot.push(alias);
    }
    for (const rootPath of sameRoot) {
      const again = store.grant({ rootPath, permissions: ["restore-owned"] });
      await expect(again).rejects.toThrow(grant.id);
      await expectCode(again, "duplicate-grant");
    }
    expect((await store.load()).policy).toMatchObject({ policyVersion: 1, grants: [grant] });

    const nested = await makeDir(root, "nested");
    await store.grant({ rootPath: nested, permissions: ["restore-owned"] });
    await store.revoke(grant.id);
    const replaced = await store.grant({ rootPath: root, permissions: ["restore-owned"] });
    expect(replaced.policyVersion).toBe(4);
  });

  it("keeps every one of several concurrent changes, within and across stores", async () => {
    const { homeDir, store, newStore } = await setUp();
    const roots = await Promise.all(
      Array.from({ length: 8 }, (_, index) => makeDir(homeDir, `skills-${index}`)),
    );
    const other = newStore();
    const granted = await Promise.all(
      roots.map((rootPath, index) =>
        (index % 2 === 0 ? store : other).grant({ rootPath, permissions: ["archive-owned"] }),
      ),
    );
    expect(granted.map((entry) => entry.policyVersion).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    const { policy } = await store.load();
    expect(policy.policyVersion).toBe(8);
    expect(policy.grants.map((entry) => entry.realPath).sort()).toEqual([...roots].sort());

    const racing = await Promise.allSettled([
      store.revoke(granted[0]!.grant.id),
      other.revoke(granted[0]!.grant.id),
      other.revoke(granted[1]!.grant.id),
    ]);
    expect(racing.map((outcome) => outcome.status).sort()).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
    const after = (await store.load()).policy;
    expect(after.policyVersion).toBe(10);
    expect(after.grants).toHaveLength(6);
  });

  it("changes nothing while another process holds the lock", async () => {
    const { file, store, newStore, root } = await setUp();
    const { grant } = await store.grant({ rootPath: root, permissions: ["archive-owned"] });
    const before = await fs.readFile(file, "utf8");
    await withFileLock(`${file}.lock`, async () => {
      const impatient = newStore({ lock: { timeoutMs: 20, retryIntervalMs: 5 } });
      await expect(impatient.revoke(grant.id)).rejects.toBeInstanceOf(FileLockTimeoutError);
    });
    expect(await fs.readFile(file, "utf8")).toBe(before);
  });

  it("starts over from a corrupted file, keeping a backup and saying so", async () => {
    const { file, store, root } = await setUp();
    const emitted = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{ torn", "utf8");
    const { policyVersion, grant } = await store.grant({
      rootPath: root,
      permissions: ["archive-owned"],
    });
    expect(policyVersion).toBe(1);
    expect(emitted).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("permissions.json was corrupted"),
    );
    expect(await store.load()).toMatchObject({
      policy: { grants: [grant] },
      recoveredFromCorruption: false,
    });
    const backups = (await fs.readdir(path.dirname(file))).filter((name) =>
      name.includes(".corrupt-"),
    );
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(path.dirname(file), backups[0]!), "utf8")).toBe("{ torn");
  });

  it.skipIf(!isPosix || process.getuid?.() === 0)(
    "never overwrites a file it cannot read",
    async () => {
      const { file, store, homeDir, root } = await setUp();
      await store.grant({ rootPath: root, permissions: ["archive-owned"] });
      const before = await fs.readFile(file, "utf8");
      const other = await makeDir(homeDir, "other");
      await fs.chmod(file, 0o000);
      const refused = store.grant({ rootPath: other, permissions: ["archive-owned"] });
      await expect(refused).rejects.toMatchObject({ code: "EACCES" });
      await fs.chmod(file, 0o600);
      expect(await fs.readFile(file, "utf8")).toBe(before);
    },
  );

  it("does not move a file aside that was replaced by a valid one meanwhile", async () => {
    const { file, store, newStore } = await setUp();
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{ torn", "utf8");
    const valid: PermissionPolicy = { schemaVersion: 1, policyVersion: 7, grants: [] };
    let loading: ReturnType<PermissionPolicyStore["load"]> | undefined;
    await withFileLock(`${file}.lock`, async () => {
      loading = store.load();
      // Reports the corruption without waiting for ever, and leaves the file alone.
      const impatient = newStore({ lock: { timeoutMs: 20, retryIntervalMs: 5 } });
      expect(await impatient.load()).toEqual({
        policy: DEFAULT_PERMISSION_POLICY,
        recoveredFromCorruption: true,
      });
      expect(await fs.readFile(file, "utf8")).toBe("{ torn");
      await store.save(valid);
    });
    expect(await loading).toEqual({ policy: valid, recoveredFromCorruption: false });
    expect(await fs.readdir(path.dirname(file))).toEqual(["permissions.json"]);
  });

  it("describes a grant by where its path leads now", async () => {
    const { homeDir, store, root } = await setUp();
    const { grant } = await store.grant({
      rootPath: root,
      permissions: ["archive-owned"],
      note: "mine",
    });
    expect(await store.toDto(grant)).toEqual({
      ...grant,
      liveRealPath: root,
      exists: true,
      repointed: false,
    });

    const gone = { ...grant, liveRealPath: null, exists: false, repointed: false };
    await fs.rename(root, `${root}-moved`);
    expect(await store.toDto(grant)).toEqual(gone);
    await fs.writeFile(root, "now a file", "utf8");
    expect(await store.toDto(grant)).toEqual(gone);

    await fs.rm(root);
    const elsewhere = await makeDir(homeDir, "elsewhere");
    await fs.symlink(elsewhere, root, isPosix ? "dir" : "junction");
    expect(await store.toDto(grant)).toEqual({
      ...grant,
      liveRealPath: elsewhere,
      exists: true,
      repointed: true,
    });
  });
});
