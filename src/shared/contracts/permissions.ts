import type { OperationPermission } from "./operations.js";

export interface PermissionGrantDto {
  id: string;
  /** Absolute lexical path as approved by the user (display only). */
  rootPath: string;
  /** Real path stored at grant time (containment target). */
  realPath: string;
  /** Current live real path, or null when missing / not a directory. */
  liveRealPath: string | null;
  exists: boolean;
  /** True when the live real path no longer matches `realPath`. */
  repointed: boolean;
  permissions: OperationPermission[];
  grantedAt: string;
  note?: string;
}

export interface PermissionsResponse {
  policyVersion: number;
  grants: PermissionGrantDto[];
  recoveredFromCorruption: boolean;
}

export interface PermissionGrantResponse {
  policyVersion: number;
  grant: PermissionGrantDto;
}

export interface CreatePermissionGrantRequest {
  rootPath: string;
  permissions: OperationPermission[];
  note?: string;
  confirm: true;
}
