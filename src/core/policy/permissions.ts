import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { z } from "zod";
import type { OperationPermission } from "../../shared/contracts/operations.js";
import type { PermissionGrantDto } from "../../shared/contracts/permissions.js";
import type { InstanceLinkType } from "../../shared/contracts/skills.js";
import { toSupportedOs, type SupportedOs } from "../../shared/os.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";
import {
  backupCorruptFile,
  createSerialQueue,
  withFileLock,
  writeFileAtomic,
  type FileLockOptions,
} from "../storage/atomic.js";
import {
  isProtectedOwnership,
  OWNERSHIP_REASON,
  type OwnershipClassification,
} from "./ownership.js";

type PermissionClass = "read" | "export" | "mutation";

/** Exhaustive by type: a new OperationPermission must be classified here. */
const PERMISSION_CLASS: Record<OperationPermission, PermissionClass> = {
  scan: "read",
  "read-content": "read",
  "export-content": "export",
  "install-managed": "mutation",
  "update-managed": "mutation",
  "unlink-owned": "mutation",
  "archive-owned": "mutation",
  "restore-owned": "mutation",
};

/** Every permission that can be granted, derived so that none can be missing. */
export const ALL_OPERATION_PERMISSIONS: readonly OperationPermission[] = Object.keys(
  PERMISSION_CLASS,
) as OperationPermission[];

export const operationPermissionSchema = z.enum(ALL_OPERATION_PERMISSIONS);

export function isValidOperationPermission(value: string): value is OperationPermission {
  return (ALL_OPERATION_PERMISSIONS as readonly string[]).includes(value);
}

/**
 * The only permissions the home directory carries implicitly. Everything else
 * needs an explicit grant on a narrower root.
 */
export const DEFAULT_READ_PERMISSIONS: readonly OperationPermission[] = ["scan", "read-content"];

const permissionGrantSchema = z.strictObject({
  id: z.string().min(1),
  /** Absolute lexical path as the user approved it (display only). */
  rootPath: z.string().min(1),
  /** Real path at grant time; the only path containment is checked against. */
  realPath: z.string().min(1),
  permissions: z.array(operationPermissionSchema),
  grantedAt: z.string().min(1),
  note: z.string().optional(),
});

export const permissionPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Callers bump this on every grant change so older plans stop matching. */
  policyVersion: z.number().int().nonnegative(),
  grants: z.array(permissionGrantSchema).default([]),
});

export type PermissionGrant = z.infer<typeof permissionGrantSchema>;
export type PermissionPolicy = z.infer<typeof permissionPolicySchema>;

export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  schemaVersion: 1,
  policyVersion: 0,
  grants: [],
};

/** Rejects empty, NUL-carrying, relative, drive-less and traversing paths. */
function isUsableRealPath(value: string, os: SupportedOs): boolean {
  if (value.trim().length === 0 || value.includes("\0")) {
    return false;
  }
  if (!pathModuleFor(os).isAbsolute(value)) {
    return false;
  }
  if (os === "win32" && !/^([a-z]:[\\/]|[\\/]{2})/i.test(value)) {
    return false;
  }
  return !value.split(os === "win32" ? /[\\/]/ : "/").includes("..");
}

/** Filesystem roots, the home directory and its ancestors (as for approved roots). */
function isTooBroad(grantRealPath: string, homeRealPath: string | null, os: SupportedOs): boolean {
  const p = pathModuleFor(os);
  const normalized = p.normalize(grantRealPath);
  return (
    p.parse(normalized).root === normalized ||
    (homeRealPath !== null && isPathInside(normalized, homeRealPath, os))
  );
}

export interface PermissionCheckOptions {
  /** Real home path; enables its implicit read access and the too-broad check. */
  homeRealPath?: string | null;
}

/**
 * Whether local policy grants `permission` on `targetRealPath`. Grants never
 * imply one another: reading does not widen into export or any mutation, and
 * an export/mutation grant covering the home directory or a filesystem root
 * is ignored even when it is written out explicitly.
 *
 * `targetRealPath` must be freshly resolved. For operations on a link itself
 * pass the real path of its parent joined with the link name, not the real
 * path of the link target.
 */
export function hasPermission(
  policy: PermissionPolicy,
  targetRealPath: string,
  permission: OperationPermission,
  os: SupportedOs,
  opts: PermissionCheckOptions = {},
): boolean {
  if (!isUsableRealPath(targetRealPath, os)) {
    return false;
  }
  const home =
    typeof opts.homeRealPath === "string" && isUsableRealPath(opts.homeRealPath, os)
      ? opts.homeRealPath
      : null;
  if (
    home !== null &&
    DEFAULT_READ_PERMISSIONS.includes(permission) &&
    isPathInside(home, targetRealPath, os)
  ) {
    return true;
  }
  return policy.grants.some(
    (grant) =>
      grant.permissions.includes(permission) &&
      isUsableRealPath(grant.realPath, os) &&
      (PERMISSION_CLASS[permission] === "read" || !isTooBroad(grant.realPath, home, os)) &&
      isPathInside(grant.realPath, targetRealPath, os),
  );
}

export type OperationBlocker =
  | "permission-not-granted"
  | "protected-source"
  | "read-only-source"
  | "write-authority-unverified"
  | "parent-directory-read-only"
  | "parent-directory-unverified"
  | "content-not-readable"
  | "not-a-link"
  | "not-hub-managed";

export interface OperationAuthorityParams {
  policy: PermissionPolicy;
  permission: OperationPermission;
  /** See {@link hasPermission} for what to pass when the target is a link. */
  targetRealPath: string;
  os: SupportedOs;
  /** Null when home cannot be resolved; implicit home reads are then off. */
  homeRealPath: string | null;
  /** For install/restore: the classification of the destination path. */
  classification: OwnershipClassification;
  linkType: InstanceLinkType;
  /** Live probe of the directory holding the target entry; null if unknown. */
  parentDirWritable: boolean | null;
}

export interface OperationAuthorityDecision {
  allowed: boolean;
  /** Every reason the operation is refused; empty iff allowed. */
  blockers: OperationBlocker[];
}

/**
 * Combines the two independent gates (Astra §5.2): the user granted this
 * permission here, AND the source is one the Hub may touch. A grant never
 * overrides plugin/vendor/system ownership, an external link target, or
 * read-only state.
 */
export function checkOperationAllowed(
  params: OperationAuthorityParams,
): OperationAuthorityDecision {
  const { permission, classification } = params;
  const blockers: OperationBlocker[] = [];

  if (
    !hasPermission(params.policy, params.targetRealPath, permission, params.os, {
      homeRealPath: params.homeRealPath,
    })
  ) {
    blockers.push("permission-not-granted");
  }

  if (PERMISSION_CLASS[permission] === "mutation") {
    blockers.push(...mutationBlockers(params));
  } else if (
    permission !== "scan" &&
    (classification.reasons.includes(OWNERSHIP_REASON.outsideBoundary) ||
      classification.reasons.includes(OWNERSHIP_REASON.unreadable))
  ) {
    // Listing such an entry is fine; its content is never read or exported.
    blockers.push("content-not-readable");
  }

  return { allowed: blockers.length === 0, blockers };
}

function mutationBlockers(params: OperationAuthorityParams): OperationBlocker[] {
  const { permission, classification, linkType, parentDirWritable } = params;
  if (
    isProtectedOwnership(classification.ownership) ||
    classification.writeAuthority === "protected"
  ) {
    return ["protected-source"];
  }
  const isLink = linkType === "symlink" || linkType === "junction";
  // Unlinking never touches the target, so a target that merely cannot be
  // written to is no obstacle. Every other read-only reason still is.
  const onlyTargetReadOnly =
    classification.reasons.length > 0 &&
    classification.reasons.every((reason) => reason === OWNERSHIP_REASON.filesystemReadOnly);
  if (classification.readOnly && !(isLink && permission === "unlink-owned" && onlyTargetReadOnly)) {
    return ["read-only-source"];
  }

  const blockers: OperationBlocker[] = [];
  if (permission === "unlink-owned" && !isLink) {
    blockers.push("not-a-link");
  }
  if (permission === "update-managed" && classification.ownership !== "hub-managed") {
    blockers.push("not-hub-managed");
  }

  // Creating an entry, or removing a link, only changes the parent directory.
  // Requiring a writable target there would make broken links (nothing left
  // to probe) impossible to clean up. Moving or updating a real directory
  // needs both.
  const parentOnly =
    permission === "install-managed" ||
    permission === "restore-owned" ||
    (isLink && (permission === "unlink-owned" || permission === "archive-owned"));
  if (!parentOnly && classification.writeAuthority !== "writable") {
    blockers.push("write-authority-unverified");
  }
  if (permission !== "update-managed" && parentDirWritable !== true) {
    blockers.push(
      parentDirWritable === false ? "parent-directory-read-only" : "parent-directory-unverified",
    );
  }
  return blockers;
}

export type PermissionPolicyErrorCode =
  | "invalid-path"
  | "not-absolute"
  | "path-not-found"
  | "not-a-directory"
  | "root-too-broad"
  | "invalid-permissions"
  | "not-found"
  | "duplicate-grant";

export class PermissionPolicyError extends Error {
  constructor(
    readonly code: PermissionPolicyErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PermissionPolicyError";
  }
}

export interface PermissionPolicyLoadResult {
  policy: PermissionPolicy;
  /** Set when a corrupted file was moved aside; all grants are gone then. */
  recoveredFromCorruption: boolean;
}

export interface PermissionPolicyStoreOptions {
  /** Home for the too-broad check of new grants; defaults to the user's home. */
  homeDir?: string;
  /** Defaults to the OS this process runs on. */
  os?: SupportedOs;
  lock?: FileLockOptions;
}

export interface PermissionGrantInput {
  rootPath: string;
  permissions: readonly OperationPermission[];
  note?: string | undefined;
  /** These two override the options of the store. */
  homeDir?: string;
  os?: SupportedOs;
}

/** Longest note a grant keeps. The API and the CLI refuse longer ones. */
export const MAX_GRANT_NOTE_LENGTH = 256;

const GRANTS_LOST =
  "permissions.json was corrupted, backed up, and reset to empty; " +
  "earlier grants have to be recreated";

/** Null when the content is not a valid policy. */
function parsePolicy(raw: string): PermissionPolicy | null {
  try {
    return permissionPolicySchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Resolves what a new grant would cover; the stored real path is what counts later. */
async function resolveGrantRoot(
  rawPath: string,
  os: SupportedOs,
): Promise<{ rootPath: string; realPath: string }> {
  const p = pathModuleFor(os);
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new PermissionPolicyError("invalid-path", "path is empty");
  }
  if (trimmed.includes("\0")) {
    throw new PermissionPolicyError("invalid-path", "path contains a NUL byte");
  }
  if (!p.isAbsolute(trimmed)) {
    throw new PermissionPolicyError("not-absolute", "a grant needs an absolute path");
  }
  if (!isUsableRealPath(trimmed, os)) {
    throw new PermissionPolicyError(
      "invalid-path",
      `path must not contain ".." and needs a drive on Windows: ${trimmed}`,
    );
  }
  let realPath: string;
  let isDirectory: boolean;
  try {
    // Checks the resolved path, so that what is stored is what was looked at.
    realPath = await fs.realpath(trimmed);
    isDirectory = (await fs.stat(realPath)).isDirectory();
  } catch {
    throw new PermissionPolicyError("path-not-found", `path does not exist: ${trimmed}`);
  }
  if (!isDirectory) {
    throw new PermissionPolicyError("not-a-directory", `path is not a directory: ${trimmed}`);
  }
  return { rootPath: p.normalize(trimmed), realPath };
}

function checkedPermissions(requested: readonly OperationPermission[]): OperationPermission[] {
  const permissions = [...new Set(requested)].sort();
  if (permissions.length === 0) {
    throw new PermissionPolicyError("invalid-permissions", "a grant needs at least one permission");
  }
  const unknown = permissions.filter((permission) => !isValidOperationPermission(permission));
  if (unknown.length > 0) {
    throw new PermissionPolicyError(
      "invalid-permissions",
      `unknown permission: ${unknown.join(", ")}; ` +
        `must be one of: ${ALL_OPERATION_PERMISSIONS.join(", ")}`,
    );
  }
  return permissions;
}

/**
 * Persists the grants to $HOME/.agent-skill-hub/permissions.json, with the
 * same tmp + rename and backup-then-recover handling as ConfigStore. Every
 * failure mode loads as "nothing granted".
 *
 * Nothing is cached: each load reads the file, and each grant or revocation
 * starts from it under a file lock. Several processes share one home, and a
 * grant revoked by one must neither linger in another nor be written back.
 */
export class PermissionPolicyStore {
  private readonly serialize = createSerialQueue();
  private lastRecoveredFromCorruption = false;

  constructor(
    private readonly filePath: string,
    private readonly opts: PermissionPolicyStoreOptions = {},
  ) {}

  async load(): Promise<PermissionPolicyLoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      return {
        policy: structuredClone(DEFAULT_PERMISSION_POLICY),
        recoveredFromCorruption: this.lastRecoveredFromCorruption,
      };
    }
    const policy = parsePolicy(raw);
    if (policy !== null) {
      this.lastRecoveredFromCorruption = false;
      return { policy, recoveredFromCorruption: false };
    }
    return this.recoverCorruptFile();
  }

  async save(policy: PermissionPolicy): Promise<void> {
    const payload = permissionPolicySchema.parse(policy);
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    // Owner-only and exclusive: this file decides what may be changed on disk.
    await writeFileAtomic(this.filePath, body, { mode: 0o600 });
    this.lastRecoveredFromCorruption = false;
  }

  /**
   * Adds a grant for one directory. A directory has at most one grant: changing
   * it means revoking the old one first, so authority never widens unnoticed.
   */
  async grant(
    input: PermissionGrantInput,
  ): Promise<{ policyVersion: number; grant: PermissionGrant }> {
    const os = input.os ?? this.os();
    const { rootPath, realPath } = await resolveGrantRoot(input.rootPath, os);
    const permissions = checkedPermissions(input.permissions);
    if (permissions.some((permission) => PERMISSION_CLASS[permission] !== "read")) {
      const homeDir = input.homeDir ?? this.opts.homeDir ?? homedir();
      const realHome = await fs.realpath(homeDir).catch(() => homeDir);
      if (isTooBroad(realPath, realHome, os)) {
        throw new PermissionPolicyError(
          "root-too-broad",
          "a filesystem root, the home directory and its ancestors can only be granted for " +
            "reading; choose a narrower directory",
        );
      }
    }
    const note = input.note?.trim().slice(0, MAX_GRANT_NOTE_LENGTH);

    return this.exclusively(async () => {
      const current = await this.readForUpdate();
      const identity = normalizePathForId(realPath, os);
      const existing = current.grants.find(
        (entry) => normalizePathForId(entry.realPath, os) === identity,
      );
      if (existing !== undefined) {
        throw new PermissionPolicyError(
          "duplicate-grant",
          `this directory already has the grant ${existing.id}; revoke it first to change it`,
        );
      }
      const grant: PermissionGrant = {
        id: randomUUID(),
        rootPath,
        realPath,
        permissions,
        grantedAt: new Date().toISOString(),
        ...(note ? { note } : {}),
      };
      const policyVersion = await this.commit(current, [...current.grants, grant]);
      return { policyVersion, grant };
    });
  }

  /** Takes effect for the next operation, including plans that were made before. */
  async revoke(grantId: string): Promise<{ policyVersion: number; removed: PermissionGrant }> {
    return this.exclusively(async () => {
      const current = await this.readForUpdate();
      const removed = current.grants.find((entry) => entry.id === grantId);
      if (removed === undefined) {
        throw new PermissionPolicyError("not-found", `no such permission grant: ${grantId}`);
      }
      const policyVersion = await this.commit(
        current,
        current.grants.filter((entry) => entry.id !== grantId),
      );
      return { policyVersion, removed };
    });
  }

  /** Evaluates a stored grant against the live filesystem for display. */
  async toDto(grant: PermissionGrant, os: SupportedOs = this.os()): Promise<PermissionGrantDto> {
    let liveRealPath: string | null = null;
    try {
      const resolved = await fs.realpath(grant.rootPath);
      liveRealPath = (await fs.stat(resolved)).isDirectory() ? resolved : null;
    } catch {
      // Missing or unreadable: there is no live path to show.
    }
    const { id, rootPath, realPath, permissions, grantedAt, note } = grant;
    return {
      id,
      rootPath,
      realPath,
      liveRealPath,
      exists: liveRealPath !== null,
      repointed:
        liveRealPath !== null &&
        normalizePathForId(liveRealPath, os) !== normalizePathForId(realPath, os),
      permissions: [...permissions],
      grantedAt,
      ...(note === undefined ? {} : { note }),
    };
  }

  private os(): SupportedOs {
    return this.opts.os ?? toSupportedOs(process.platform);
  }

  /** Not reentrant: `task` must not call another method that takes the lock. */
  private exclusively<T>(task: () => Promise<T>): Promise<T> {
    return this.serialize(() => withFileLock(`${this.filePath}.lock`, task, this.opts.lock));
  }

  /**
   * File content, or null when there is no file. Any other failure is thrown:
   * changing a policy that cannot be read would erase it with the next write.
   */
  private async readIfPresent(): Promise<string | null> {
    try {
      return await fs.readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  /** The policy a change starts from. Only for use under the lock. */
  private async readForUpdate(): Promise<PermissionPolicy> {
    const raw = await this.readIfPresent();
    const policy = raw === null ? null : parsePolicy(raw);
    if (policy !== null) {
      return policy;
    }
    if (raw !== null) {
      await backupCorruptFile(this.filePath);
      // The next load finds a valid file again, so this is the only notice.
      process.emitWarning(GRANTS_LOST);
    }
    return structuredClone(DEFAULT_PERMISSION_POLICY);
  }

  private async commit(current: PermissionPolicy, grants: PermissionGrant[]): Promise<number> {
    const policyVersion = current.policyVersion + 1;
    await this.save({ ...current, policyVersion, grants });
    return policyVersion;
  }

  /**
   * Moves a corrupted file aside. Looks again under the lock first: since the
   * plain read, another process may have replaced the file with a valid one,
   * which must not be moved. When the lock cannot be had the file stays, and
   * the next load reports it again.
   */
  private async recoverCorruptFile(): Promise<PermissionPolicyLoadResult> {
    const lost = {
      policy: structuredClone(DEFAULT_PERMISSION_POLICY),
      recoveredFromCorruption: true,
    };
    try {
      return await this.exclusively(async () => {
        const raw = await this.readIfPresent();
        const policy = raw === null ? null : parsePolicy(raw);
        if (policy !== null) {
          return { policy, recoveredFromCorruption: false };
        }
        await backupCorruptFile(this.filePath);
        this.lastRecoveredFromCorruption = true;
        return lost;
      });
    } catch {
      this.lastRecoveredFromCorruption = true;
      return lost;
    }
  }
}
