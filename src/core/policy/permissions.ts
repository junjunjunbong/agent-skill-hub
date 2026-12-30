import fs from "node:fs/promises";
import { z } from "zod";
import type { OperationPermission } from "../../shared/contracts/operations.js";
import type { InstanceLinkType } from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside, pathModuleFor } from "../paths.js";
import { backupCorruptFile, writeFileAtomic } from "../storage/atomic.js";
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
  permissions: z.array(z.enum(Object.keys(PERMISSION_CLASS) as OperationPermission[])),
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

export interface PermissionPolicyLoadResult {
  policy: PermissionPolicy;
  /** Set when a corrupted file was moved aside; all grants are gone then. */
  recoveredFromCorruption: boolean;
}

/**
 * Persists the grants to $HOME/.agent-skill-hub/permissions.json, with the
 * same tmp + rename and backup-then-recover handling as ConfigStore. Every
 * failure mode loads as "nothing granted".
 */
export class PermissionPolicyStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<PermissionPolicyLoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      return { policy: structuredClone(DEFAULT_PERMISSION_POLICY), recoveredFromCorruption: false };
    }
    try {
      const policy = permissionPolicySchema.parse(JSON.parse(raw));
      return { policy, recoveredFromCorruption: false };
    } catch {
      await this.backupCorruptFile();
      return { policy: structuredClone(DEFAULT_PERMISSION_POLICY), recoveredFromCorruption: true };
    }
  }

  async save(policy: PermissionPolicy): Promise<void> {
    const payload = permissionPolicySchema.parse(policy);
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    // Owner-only and exclusive: this file decides what may be changed on disk.
    await writeFileAtomic(this.filePath, body, { mode: 0o600 });
  }

  private async backupCorruptFile(): Promise<void> {
    await backupCorruptFile(this.filePath);
  }
}
