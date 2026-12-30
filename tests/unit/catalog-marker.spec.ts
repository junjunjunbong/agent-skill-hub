import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HUB_MANAGED_MARKER,
  hubManagedMarkerSchema,
  MAX_HUB_MARKER_BYTES,
  readHubManagedMarker,
  verifyMarkerAgainstAuthority,
  writeHubManagedMarker,
  type HubManagedMarkerAuthority,
  type HubManagedMarkerReadResult,
  type HubManagedMarkerVerification,
} from "../../src/core/catalog/marker.js";
import { HUB_MANAGED_MARKER as POLICY_MARKER } from "../../src/core/policy/ownership.js";
import type { HubManagedMarkerPayload } from "../../src/shared/contracts/catalog.js";
import { makeDir, makeTmpHome, type TmpHome } from "../helpers/tmp-home.js";

const isPosix = process.platform !== "win32";
const isRoot = process.getuid?.() === 0;

const PAYLOAD: HubManagedMarkerPayload = {
  schemaVersion: 1,
  skillId: "skill-1",
  installationId: "inst-1",
  markerNonce: "0123456789abcdef",
  installedTreeDigest: "a".repeat(64),
  createdAt: "2026-12-30T00:00:00.000Z",
};

const homes: TmpHome[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

async function newHome(): Promise<string> {
  const home = await makeTmpHome();
  homes.push(home);
  return home.homeDir;
}

async function newSkillDir(): Promise<string> {
  return makeDir(await newHome(), "skills/demo");
}

/** A skill directory whose marker holds exactly `body`. */
async function skillDirWith(body: string): Promise<string> {
  const dir = await newSkillDir();
  await fs.writeFile(path.join(dir, HUB_MANAGED_MARKER), body, "utf8");
  return dir;
}

describe("readHubManagedMarker", () => {
  it("shares the marker name with the ownership policy", () => {
    expect(HUB_MANAGED_MARKER).toBe(POLICY_MARKER);
    expect(MAX_HUB_MARKER_BYTES).toBe(16_384);
  });

  it("reports a missing marker, directory or parent as missing", async () => {
    const dir = await newSkillDir();
    expect(await readHubManagedMarker(dir)).toEqual({ status: "missing" });
    expect(await readHubManagedMarker(path.join(dir, "gone"))).toEqual({ status: "missing" });
    const file = path.join(dir, "SKILL.md");
    await fs.writeFile(file, "x", "utf8");
    // Windows reports ENOENT and POSIX ENOTDIR here.
    expect(await readHubManagedMarker(file)).toEqual({ status: "missing" });
  });

  it.skipIf(!isPosix)("never follows a symlinked marker, dangling or not", async () => {
    const dir = await newSkillDir();
    const real = path.join(await skillDirWith(JSON.stringify(PAYLOAD)), HUB_MANAGED_MARKER);
    const link = path.join(dir, HUB_MANAGED_MARKER);
    for (const target of [real, path.join(dir, "gone")]) {
      await fs.symlink(target, link);
      expect(await readHubManagedMarker(dir)).toEqual({
        status: "invalid",
        reason: "not-regular-file",
      });
      await fs.unlink(link);
    }
  });

  it.skipIf(!isPosix)("refuses a symlink swapped in after the lstat", async () => {
    const real = path.join(await skillDirWith(JSON.stringify(PAYLOAD)), HUB_MANAGED_MARKER);
    const dir = await newSkillDir();
    const regular = await fs.lstat(real);
    await fs.symlink(real, path.join(dir, HUB_MANAGED_MARKER));
    vi.spyOn(fs, "lstat").mockResolvedValueOnce(regular);
    expect(await readHubManagedMarker(dir)).toEqual({
      status: "invalid",
      reason: "not-regular-file",
    });
  });

  it("refuses a directory named like the marker", async () => {
    const dir = await newSkillDir();
    await fs.mkdir(path.join(dir, HUB_MANAGED_MARKER));
    expect(await readHubManagedMarker(dir)).toEqual({
      status: "invalid",
      reason: "not-regular-file",
    });
  });

  it.skipIf(!isPosix)("refuses a FIFO without blocking, even one swapped in late", async () => {
    const dir = await newSkillDir();
    const regular = await fs.lstat(
      path.join(await skillDirWith(JSON.stringify(PAYLOAD)), HUB_MANAGED_MARKER),
    );
    execFileSync("mkfifo", [path.join(dir, HUB_MANAGED_MARKER)]);
    const refused = { status: "invalid", reason: "not-regular-file" };
    expect(await readHubManagedMarker(dir)).toEqual(refused);
    vi.spyOn(fs, "lstat").mockResolvedValueOnce(regular);
    expect(await readHubManagedMarker(dir)).toEqual(refused);
  });

  it("accepts a marker of exactly the size limit and refuses one byte more", async () => {
    const atLimit = JSON.stringify(PAYLOAD).padEnd(MAX_HUB_MARKER_BYTES, " ");
    expect(await readHubManagedMarker(await skillDirWith(atLimit))).toEqual({
      status: "ok",
      payload: PAYLOAD,
    });
    expect(await readHubManagedMarker(await skillDirWith(`${atLimit} `))).toEqual({
      status: "invalid",
      reason: "too-large",
    });
  });

  it.each(["", "{ torn", "\u0000", "undefined"])("reports invalid JSON: %j", async (body) => {
    expect(await readHubManagedMarker(await skillDirWith(body))).toEqual({
      status: "invalid",
      reason: "invalid-json",
    });
  });

  it.each<[string, unknown]>([
    ["empty object", {}],
    ["null", null],
    ["array", [PAYLOAD]],
    ["unknown field", { ...PAYLOAD, trusted: true }],
    ["other schema version", { ...PAYLOAD, schemaVersion: 2 }],
    ["empty skillId", { ...PAYLOAD, skillId: "" }],
    ["overlong skillId", { ...PAYLOAD, skillId: "s".repeat(129) }],
    ["empty installationId", { ...PAYLOAD, installationId: "" }],
    ["overlong installationId", { ...PAYLOAD, installationId: "i".repeat(129) }],
    ["short nonce", { ...PAYLOAD, markerNonce: "n".repeat(15) }],
    ["overlong nonce", { ...PAYLOAD, markerNonce: "n".repeat(257) }],
    ["short digest", { ...PAYLOAD, installedTreeDigest: "a".repeat(63) }],
    ["upper-case digest", { ...PAYLOAD, installedTreeDigest: "A".repeat(64) }],
    ["digest with a trailing newline", { ...PAYLOAD, installedTreeDigest: `${"a".repeat(64)}\n` }],
    ["empty createdAt", { ...PAYLOAD, createdAt: "" }],
    ["overlong createdAt", { ...PAYLOAD, createdAt: "2".repeat(65) }],
  ])("rejects a payload violating the schema: %s", async (_label, value) => {
    expect(hubManagedMarkerSchema.safeParse(value).success).toBe(false);
    expect(await readHubManagedMarker(await skillDirWith(JSON.stringify(value)))).toEqual({
      status: "invalid",
      reason: "invalid-schema",
    });
  });

  it.skipIf(!isPosix || isRoot)("reports what it may not read instead of throwing", async () => {
    const dir = await skillDirWith(JSON.stringify(PAYLOAD));
    const unreadable = { status: "invalid", reason: "unreadable" };
    await fs.chmod(path.join(dir, HUB_MANAGED_MARKER), 0o000);
    expect(await readHubManagedMarker(dir)).toEqual(unreadable);
    await fs.chmod(dir, 0o000);
    try {
      expect(await readHubManagedMarker(dir)).toEqual(unreadable);
    } finally {
      await fs.chmod(dir, 0o755);
    }
    expect(await readHubManagedMarker(`${dir}\0`)).toEqual(unreadable);
  });
});

describe("writeHubManagedMarker", () => {
  it("round-trips, deterministically formatted and without leftovers", async () => {
    const dir = await newSkillDir();
    const shuffled = Object.fromEntries(
      Object.entries(PAYLOAD).reverse(),
    ) as unknown as HubManagedMarkerPayload;
    for (const payload of [PAYLOAD, shuffled]) {
      await writeHubManagedMarker(dir, payload);
      expect(await readHubManagedMarker(dir)).toEqual({ status: "ok", payload: PAYLOAD });
      expect(await fs.readFile(path.join(dir, HUB_MANAGED_MARKER), "utf8")).toBe(
        `${JSON.stringify(PAYLOAD, null, 2)}\n`,
      );
    }
    expect(await fs.readdir(dir)).toEqual([HUB_MANAGED_MARKER]);
    if (isPosix) {
      const { mode } = await fs.stat(path.join(dir, HUB_MANAGED_MARKER));
      expect(mode & 0o777).toBe(0o644 & ~process.umask());
    }
  });

  it("can always read back the largest payload it accepts", async () => {
    const dir = await newSkillDir();
    const largest: HubManagedMarkerPayload = {
      ...PAYLOAD,
      // Escaped as \u0001, the longest JSON form of one character.
      skillId: "\u0001".repeat(128),
      installationId: "\u0001".repeat(128),
      markerNonce: "\u0001".repeat(256),
      createdAt: "\u0001".repeat(64),
    };
    await writeHubManagedMarker(dir, largest);
    expect(await readHubManagedMarker(dir)).toEqual({ status: "ok", payload: largest });
  });

  it.each<[string, Record<string, unknown>]>([
    ["unknown field", { ...PAYLOAD, trusted: true }],
    ["short nonce", { ...PAYLOAD, markerNonce: "short" }],
    ["bad digest", { ...PAYLOAD, installedTreeDigest: "xyz" }],
  ])("refuses an invalid payload without writing: %s", async (_label, value) => {
    const dir = await newSkillDir();
    await expect(
      writeHubManagedMarker(dir, value as unknown as HubManagedMarkerPayload),
    ).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("refuses anything but an existing directory at an absolute path", async () => {
    const dir = await newSkillDir();
    const missing = path.join(dir, "missing");
    await expect(writeHubManagedMarker(missing, PAYLOAD)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });

    const file = path.join(dir, "SKILL.md");
    await fs.writeFile(file, "x", "utf8");
    await expect(writeHubManagedMarker(file, PAYLOAD)).rejects.toThrow("not a real directory");
    // An empty path would otherwise mean the working directory.
    for (const relative of ["", ".", "skills/demo"]) {
      await expect(writeHubManagedMarker(relative, PAYLOAD)).rejects.toThrow("non-absolute");
    }
    expect(await fs.readdir(dir)).toEqual(["SKILL.md"]);
  });

  it.skipIf(!isPosix)(
    "refuses a symlinked skill directory, also with a trailing slash",
    async () => {
      const dir = await newSkillDir();
      const link = path.join(path.dirname(dir), "alias");
      await fs.symlink(dir, link);
      for (const target of [link, `${link}/`, `${link}/.`]) {
        await expect(writeHubManagedMarker(target, PAYLOAD)).rejects.toThrow(
          "not a real directory",
        );
      }
      expect(await fs.readdir(dir)).toEqual([]);
    },
  );

  it.skipIf(!isPosix)("replaces a symlinked marker instead of writing through it", async () => {
    const dir = await newSkillDir();
    const victim = path.join(await newHome(), "victim.json");
    await fs.writeFile(victim, "untouched", "utf8");
    await fs.symlink(victim, path.join(dir, HUB_MANAGED_MARKER));
    await writeHubManagedMarker(dir, PAYLOAD);
    expect(await fs.readFile(victim, "utf8")).toBe("untouched");
    expect(await readHubManagedMarker(dir)).toEqual({ status: "ok", payload: PAYLOAD });
  });
});

describe("verifyMarkerAgainstAuthority", () => {
  const MISSING: HubManagedMarkerReadResult = { status: "missing" };
  const INVALID: HubManagedMarkerReadResult = { status: "invalid", reason: "invalid-json" };
  const OK = okWith({});
  const AUTHORITY: HubManagedMarkerAuthority = {
    skillId: PAYLOAD.skillId,
    installationId: PAYLOAD.installationId,
    markerNonce: PAYLOAD.markerNonce,
  };
  const NO_NONCE: HubManagedMarkerAuthority = { ...AUTHORITY, markerNonce: null };
  const WITH_DIGEST: HubManagedMarkerAuthority = {
    ...AUTHORITY,
    installedTreeDigest: PAYLOAD.installedTreeDigest,
  };

  function okWith(over: Partial<HubManagedMarkerPayload>): HubManagedMarkerReadResult {
    return { status: "ok", payload: { ...PAYLOAD, ...over } };
  }

  type Expected = [
    HubManagedMarkerVerification["markerStatus"],
    HubManagedMarkerVerification["reason"],
  ];

  it.each<[string, HubManagedMarkerReadResult, ...Expected]>([
    ["missing", MISSING, "not-expected", null],
    ["ok", OK, "mismatch", "fake-or-untracked-hub-marker"],
    ["invalid", INVALID, "mismatch", "fake-or-untracked-hub-marker"],
  ])("never verifies without a DB record: %s marker", (_label, marker, markerStatus, reason) => {
    expect(verifyMarkerAgainstAuthority(marker, null)).toEqual({
      hubManagedVerified: false,
      markerStatus,
      reason,
    });
  });

  it.each<[string, HubManagedMarkerReadResult, HubManagedMarkerAuthority, ...Expected]>([
    ["no nonce, missing", MISSING, NO_NONCE, "not-expected", null],
    ["no nonce, ok", OK, NO_NONCE, "mismatch", "marker-mismatch"],
    ["no nonce, invalid", INVALID, NO_NONCE, "mismatch", "marker-mismatch"],
    ["missing", MISSING, AUTHORITY, "missing", "marker-missing"],
    ["invalid", INVALID, AUTHORITY, "mismatch", "marker-mismatch"],
    ["wrong skillId", okWith({ skillId: "skill-2" }), AUTHORITY, "mismatch", "marker-mismatch"],
    [
      "wrong installationId",
      okWith({ installationId: "inst-2" }),
      AUTHORITY,
      "mismatch",
      "marker-mismatch",
    ],
    [
      "wrong nonce of equal length",
      okWith({ markerNonce: "0123456789abcdeX" }),
      AUTHORITY,
      "mismatch",
      "marker-mismatch",
    ],
    [
      "wrong nonce of another length",
      okWith({ markerNonce: `${PAYLOAD.markerNonce}0` }),
      AUTHORITY,
      "mismatch",
      "marker-mismatch",
    ],
    [
      // As many characters but more bytes, on which timingSafeEqual would throw.
      "wrong nonce of another byte length",
      okWith({ markerNonce: "0123456789abcde\u00e9" }),
      AUTHORITY,
      "mismatch",
      "marker-mismatch",
    ],
    ["match", OK, AUTHORITY, "verified", null],
    ["matching digest", OK, WITH_DIGEST, "verified", null],
    [
      "digest of an earlier content",
      okWith({ installedTreeDigest: "b".repeat(64) }),
      WITH_DIGEST,
      "mismatch",
      "marker-digest-stale",
    ],
    [
      "digest of an earlier content with another nonce",
      okWith({ installedTreeDigest: "b".repeat(64), markerNonce: "0123456789abcdeX" }),
      WITH_DIGEST,
      "mismatch",
      "marker-mismatch",
    ],
    [
      "digest the authority does not supply",
      okWith({ installedTreeDigest: "b".repeat(64) }),
      AUTHORITY,
      "verified",
      null,
    ],
  ])(
    "stays hub-managed by DB record whatever the marker says: %s",
    (_label, marker, authority, markerStatus, reason) => {
      expect(verifyMarkerAgainstAuthority(marker, authority)).toEqual({
        hubManagedVerified: true,
        markerStatus,
        reason,
      });
    },
  );
});
