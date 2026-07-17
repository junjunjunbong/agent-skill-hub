/** A user-approved extra root (plan §13.6, Phase 6 §3.3). */
export interface ApprovedRootDto {
  /** SHA-256 of the normalized real (or lexical) path. */
  id: string;
  /** Absolute lexical path as approved. */
  path: string;
  /** Live real path; null when the directory is currently missing. */
  realPath: string | null;
  /** Basename of the path, for display. */
  name: string;
  addedAt: string;
  exists: boolean;
}

export interface ApprovedRootsResponse {
  roots: ApprovedRootDto[];
}

export interface ApprovedRootResponse {
  root: ApprovedRootDto;
}
