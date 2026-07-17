import type {
  InstanceLinkType,
  IssueSeverity,
  ObservationSourceKind,
  PlatformObservationDto,
  SkillInstanceDto,
  SkillScope,
  SkillVariantDto,
} from "../../../shared/contracts/skills.js";

/**
 * Client-side join of the snapshot relations (plan §7) into the row shapes
 * the All Skills (§6.2) and All Instances (§6.3) tables need. The server
 * ships the raw model; aggregation happens once per snapshot in useMemo.
 */

export interface SkillRow {
  variant: SkillVariantDto;
  instances: SkillInstanceDto[];
  platformIds: string[];
  scopes: SkillScope[];
  projectIds: string[];
  linkTypes: InstanceLinkType[];
  sourceKinds: ObservationSourceKind[];
  issueCodes: string[];
  worstSeverity: IssueSeverity | null;
  latestModifiedAt: string | null;
  /** Candidate canonical path: the first plain-directory instance (plan §6.2). */
  originPath: string | null;
}

export interface InstanceRow {
  instance: SkillInstanceDto;
  skillName: string;
  /** SKILL.md content hash for the instance's variant (plan §6.3). */
  contentHash: string;
  platformIds: string[];
  sourceKinds: ObservationSourceKind[];
  worstSeverity: IssueSeverity | null;
}

function worstOf(instances: readonly SkillInstanceDto[]): IssueSeverity | null {
  let worst: IssueSeverity | null = null;
  for (const instance of instances) {
    for (const issue of instance.issues) {
      if (issue.severity === "error") {
        return "error";
      }
      if (issue.severity === "warning") {
        worst = "warning";
      } else if (worst === null) {
        worst = "info";
      }
    }
  }
  return worst;
}

function observationsByInstance(
  observations: readonly PlatformObservationDto[],
): Map<string, PlatformObservationDto[]> {
  const map = new Map<string, PlatformObservationDto[]>();
  for (const observation of observations) {
    const list = map.get(observation.instanceId);
    if (list === undefined) {
      map.set(observation.instanceId, [observation]);
    } else {
      list.push(observation);
    }
  }
  return map;
}

export function buildSkillRows(
  variants: readonly SkillVariantDto[],
  instances: readonly SkillInstanceDto[],
  observations: readonly PlatformObservationDto[],
): SkillRow[] {
  const instanceById = new Map(instances.map((instance) => [instance.id, instance]));
  const obsByInstance = observationsByInstance(observations);

  return variants.map((variant) => {
    const own = variant.instanceIds
      .map((id) => instanceById.get(id))
      .filter((instance) => instance !== undefined);
    const platformIds = new Set<string>();
    const sourceKinds = new Set<ObservationSourceKind>();
    const scopes = new Set<SkillScope>();
    const projectIds = new Set<string>();
    const linkTypes = new Set<InstanceLinkType>();
    const issueCodes = new Set<string>();
    let latestModifiedAt: string | null = null;
    let originPath: string | null = null;

    for (const instance of own) {
      scopes.add(instance.scope);
      linkTypes.add(instance.linkType);
      if (instance.projectId !== null) {
        projectIds.add(instance.projectId);
      }
      for (const issue of instance.issues) {
        issueCodes.add(issue.code);
      }
      if (
        instance.modifiedAt !== null &&
        (latestModifiedAt === null || instance.modifiedAt > latestModifiedAt)
      ) {
        latestModifiedAt = instance.modifiedAt;
      }
      if (originPath === null && instance.linkType === "directory") {
        originPath = instance.lexicalPath;
      }
      for (const observation of obsByInstance.get(instance.id) ?? []) {
        platformIds.add(observation.platformId);
        sourceKinds.add(observation.sourceKind);
      }
    }

    return {
      variant,
      instances: own,
      platformIds: [...platformIds].sort(),
      scopes: [...scopes].sort(),
      projectIds: [...projectIds].sort(),
      linkTypes: [...linkTypes].sort(),
      sourceKinds: [...sourceKinds].sort(),
      issueCodes: [...issueCodes].sort(),
      worstSeverity: worstOf(own),
      latestModifiedAt,
      originPath: originPath ?? own[0]?.lexicalPath ?? null,
    };
  });
}

export function buildInstanceRows(
  variants: readonly SkillVariantDto[],
  instances: readonly SkillInstanceDto[],
  observations: readonly PlatformObservationDto[],
): InstanceRow[] {
  const variantById = new Map(variants.map((variant) => [variant.id, variant]));
  const obsByInstance = observationsByInstance(observations);
  return instances.map((instance) => {
    const own = obsByInstance.get(instance.id) ?? [];
    return {
      instance,
      skillName: variantById.get(instance.variantId)?.name ?? "(unknown)",
      contentHash: variantById.get(instance.variantId)?.skillMdHash ?? "",
      platformIds: [...new Set(own.map((observation) => observation.platformId))].sort(),
      sourceKinds: [...new Set(own.map((observation) => observation.sourceKind))].sort(),
      worstSeverity: worstOf([instance]),
    };
  });
}

// --- Filtering (plan §6.2/§6.3: all filters combine) ---

export interface InventoryFilters {
  search: string;
  platformId: string;
  scope: "" | SkillScope;
  projectId: string;
  /** "" any · ok = no issues · error/warning/info = worst severity at least. */
  status: "" | "ok" | IssueSeverity;
  linkType: "" | InstanceLinkType;
  sourceKind: "" | ObservationSourceKind;
}

export const EMPTY_FILTERS: InventoryFilters = {
  search: "",
  platformId: "",
  scope: "",
  projectId: "",
  status: "",
  linkType: "",
  sourceKind: "",
};

function statusMatches(worst: IssueSeverity | null, wanted: InventoryFilters["status"]): boolean {
  if (wanted === "") {
    return true;
  }
  if (wanted === "ok") {
    return worst === null;
  }
  return worst === wanted;
}

export function filterSkillRows(rows: readonly SkillRow[], filters: InventoryFilters): SkillRow[] {
  const needle = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.platformId !== "" && !row.platformIds.includes(filters.platformId)) {
      return false;
    }
    if (filters.scope !== "" && !row.scopes.includes(filters.scope)) {
      return false;
    }
    if (filters.projectId !== "" && !row.projectIds.includes(filters.projectId)) {
      return false;
    }
    if (!statusMatches(row.worstSeverity, filters.status)) {
      return false;
    }
    if (filters.linkType !== "" && !row.linkTypes.includes(filters.linkType)) {
      return false;
    }
    if (filters.sourceKind !== "" && !row.sourceKinds.includes(filters.sourceKind)) {
      return false;
    }
    if (needle === "") {
      return true;
    }
    return (
      row.variant.name.toLowerCase().includes(needle) ||
      (row.variant.description ?? "").toLowerCase().includes(needle) ||
      (row.originPath ?? "").toLowerCase().includes(needle)
    );
  });
}

export function filterInstanceRows(
  rows: readonly InstanceRow[],
  filters: InventoryFilters,
): InstanceRow[] {
  const needle = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.platformId !== "" && !row.platformIds.includes(filters.platformId)) {
      return false;
    }
    if (filters.scope !== "" && row.instance.scope !== filters.scope) {
      return false;
    }
    if (filters.projectId !== "" && row.instance.projectId !== filters.projectId) {
      return false;
    }
    if (!statusMatches(row.worstSeverity, filters.status)) {
      return false;
    }
    if (filters.linkType !== "" && row.instance.linkType !== filters.linkType) {
      return false;
    }
    if (filters.sourceKind !== "" && !row.sourceKinds.includes(filters.sourceKind)) {
      return false;
    }
    if (needle === "") {
      return true;
    }
    return (
      row.skillName.toLowerCase().includes(needle) ||
      row.instance.lexicalPath.toLowerCase().includes(needle)
    );
  });
}

// --- Sorting (plan §6.2: name, modified time, instance count) ---

export type SkillSortKey = "name" | "modified" | "instances";

export function sortSkillRows(rows: SkillRow[], key: SkillSortKey): SkillRow[] {
  const sorted = [...rows];
  if (key === "name") {
    sorted.sort((a, b) => a.variant.name.localeCompare(b.variant.name));
  } else if (key === "modified") {
    sorted.sort((a, b) => (b.latestModifiedAt ?? "").localeCompare(a.latestModifiedAt ?? ""));
  } else {
    sorted.sort(
      (a, b) =>
        b.instances.length - a.instances.length || a.variant.name.localeCompare(b.variant.name),
    );
  }
  return sorted;
}

export type InstanceSortKey = "path" | "name" | "modified";

export function sortInstanceRows(rows: InstanceRow[], key: InstanceSortKey): InstanceRow[] {
  const sorted = [...rows];
  if (key === "path") {
    sorted.sort((a, b) => a.instance.lexicalPath.localeCompare(b.instance.lexicalPath));
  } else if (key === "name") {
    sorted.sort((a, b) => a.skillName.localeCompare(b.skillName));
  } else {
    sorted.sort((a, b) => (b.instance.modifiedAt ?? "").localeCompare(a.instance.modifiedAt ?? ""));
  }
  return sorted;
}
