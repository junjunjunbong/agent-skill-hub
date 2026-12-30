import type { SnapshotRootDto } from "../../shared/contracts/scans.js";
import type {
  PlatformObservationDto,
  SkillInstanceDto,
  SkillIssueCode,
} from "../../shared/contracts/skills.js";
import type { SupportedOs } from "../../shared/os.js";
import { isPathInside, normalizePathForId, pathModuleFor } from "../paths.js";

/** The snapshot slice the index needs; a full `ScanSnapshot` satisfies it. */
export interface ReverseDependencyInput {
  os: SupportedOs;
  instances: readonly Pick<
    SkillInstanceDto,
    "id" | "lexicalPath" | "resolvedPath" | "linkType" | "symlinkTarget" | "issues"
  >[];
  observations: readonly Pick<
    PlatformObservationDto,
    "platformId" | "instanceId" | "rootId" | "rootLexicalPath"
  >[];
  roots: readonly Pick<
    SnapshotRootDto,
    "rootId" | "path" | "realPath" | "status" | "scanned" | "issues"
  >[];
}

export interface ReverseDependencyOptions {
  /** Forces `hasUnknownExternalBoundaries` when the caller knows of links the scan cannot see. */
  assumeExternalDependentsPossible?: boolean;
}

export interface DependencyQueryOptions {
  /**
   * Set for content edits. Writing through a symlink rewrites its target, so
   * the target and everything else resolving to it is affected too. Removing
   * or moving the link touches only the link entry, which is the default.
   */
  throughLinks?: boolean;
}

interface ImpactFields {
  /** Instances outside the query that depend on it, directly or transitively. Sorted. */
  dependentInstanceIds: string[];
  /** Lexical paths of `dependentInstanceIds`. Sorted. */
  dependentPaths: string[];
  /** Platforms observing the queried instance(s) themselves. */
  directPlatformIds: string[];
  /** Platforms observing any dependent; may overlap `directPlatformIds`. */
  indirectPlatformIds: string[];
  /** Union of direct and indirect platforms. */
  allPlatformIds: string[];
  /** Mirrors `ReverseDependencyIndex.hasUnknownExternalBoundaries`. */
  unknownExternalDependents: boolean;
}

export interface DependencyImpact extends ImpactFields {
  instanceId: string;
}

export interface CombinedDependencyImpact extends ImpactFields {
  instanceIds: string[];
}

export interface ReverseDependencyIndex {
  /**
   * Every other instance that depends on `instanceId` (direct or transitive
   * symlinks/aliases/nested targets). Never reports what `instanceId` itself
   * points at. Throws on an id missing from the snapshot: "no dependents"
   * would be an unsafe answer for a stale id.
   */
  dependentsOf(instanceId: string, options?: DependencyQueryOptions): DependencyImpact;
  /** Combined impact for a set of selected instance ids; selected ids are not dependents. */
  impactOf(
    instanceIds: readonly string[],
    options?: DependencyQueryOptions,
  ): CombinedDependencyImpact;
  /**
   * True if reverse dependents may exist that this snapshot cannot show:
   * - a root is `external-symlink` or `permission-denied`;
   * - a root was not scanned, unless it is `missing` or `user-disabled`;
   * - a root or instance carries an issue saying the scan stopped short
   *   (see `ROOT_BOUNDARY_ISSUES` and `INSTANCE_BOUNDARY_ISSUES`);
   * - the caller passed `assumeExternalDependentsPossible`.
   * Fully scanned snapshots without those findings stay false.
   */
  readonly hasUnknownExternalBoundaries: boolean;
}

const INSTANCE_BOUNDARY_ISSUES: ReadonlySet<SkillIssueCode> = new Set<SkillIssueCode>([
  "external-symlink-target",
  "path-escape",
  "unreadable-path",
]);

const ROOT_BOUNDARY_ISSUES: ReadonlySet<SkillIssueCode> = new Set<SkillIssueCode>([
  ...INSTANCE_BOUNDARY_ISSUES,
  "scan-depth-exceeded",
]);

interface DependencyNode {
  id: string;
  lexicalPath: string;
  isLink: boolean;
  resolvedPath: string | null;
  /** Where the entry itself sits, in every known spelling. */
  locations: string[];
  /** Every path that must keep existing for this instance to keep working. */
  reliesOn: string[];
}

/** Code-unit order, so results do not depend on the host locale. */
function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function hasUnknownBoundaries(input: ReverseDependencyInput): boolean {
  return (
    input.roots.some(
      (root) =>
        root.status === "external-symlink" ||
        root.status === "permission-denied" ||
        (!root.scanned && root.status !== "missing" && root.status !== "user-disabled") ||
        root.issues.some((issue) => ROOT_BOUNDARY_ISSUES.has(issue.code)),
    ) ||
    input.instances.some((instance) =>
      instance.issues.some((issue) => INSTANCE_BOUNDARY_ISSUES.has(issue.code)),
    )
  );
}

function buildNodes(input: ReverseDependencyInput): Map<string, DependencyNode> {
  const { os } = input;
  const p = pathModuleFor(os);
  const normalize = (value: string): string => normalizePathForId(value, os);

  // A scan root may itself be a symlink, so one entry can be spelled through
  // the root's lexical path or its real path. Links may use either spelling.
  const rootAliases = new Map<string, { from: string; to: string }>();
  const addRootAlias = (from: string, to: string | null | undefined): void => {
    if (to !== null && to !== undefined && normalize(from) !== normalize(to)) {
      rootAliases.set(`${normalize(from)}\0${normalize(to)}`, { from, to });
    }
  };
  const realPathByRoot = new Map(input.roots.map((root) => [root.rootId, root.realPath]));
  for (const root of input.roots) {
    addRootAlias(root.path, root.realPath);
  }
  for (const { rootId, rootLexicalPath } of input.observations) {
    if (rootLexicalPath !== undefined) {
      addRootAlias(rootLexicalPath, realPathByRoot.get(rootId));
    }
  }
  const aliases = [...rootAliases.values()];
  const spellings = (value: string): string[] => [
    value,
    ...aliases
      .filter(({ from }) => isPathInside(from, value, os))
      .map(({ from, to }) => p.join(to, p.relative(from, value))),
  ];

  return new Map(
    input.instances.map((instance) => {
      const { symlinkTarget } = instance;
      const resolvedPath = instance.resolvedPath === null ? null : normalize(instance.resolvedPath);
      const locations = spellings(instance.lexicalPath);
      // Kept even when resolvedPath is known: only the raw target reveals the
      // intermediate links of a chain, or anything at all for a broken link.
      const linkTargets =
        symlinkTarget === null
          ? []
          : locations.flatMap((location) =>
              spellings(p.resolve(p.dirname(location), symlinkTarget)),
            );
      const node: DependencyNode = {
        id: instance.id,
        lexicalPath: instance.lexicalPath,
        isLink:
          instance.linkType === "symlink" ||
          instance.linkType === "junction" ||
          symlinkTarget !== null,
        resolvedPath,
        locations: sortedUnique(locations.map(normalize)),
        reliesOn: sortedUnique([
          ...[...locations, ...linkTargets].map(normalize),
          ...(resolvedPath === null ? [] : [resolvedPath]),
        ]),
      };
      return [instance.id, node] as const;
    }),
  );
}

/**
 * Indexes which instances stop working when another one is moved, removed, or
 * edited. B depends on A when any path B relies on (its own location, its
 * resolved path, or its raw link target) equals or sits inside a path A
 * occupies. A directory occupies its location and its real path; a link
 * occupies only its own location, so unlinking it never implicates its target
 * or sibling links to that target.
 */
export function buildReverseDependencyIndex(
  input: ReverseDependencyInput,
  options: ReverseDependencyOptions = {},
): ReverseDependencyIndex {
  const nodes = buildNodes(input);
  const hasUnknownExternalBoundaries =
    options.assumeExternalDependentsPossible === true || hasUnknownBoundaries(input);

  const platformsByInstance = new Map<string, string[]>();
  for (const { instanceId, platformId } of input.observations) {
    const platformIds = platformsByInstance.get(instanceId);
    if (platformIds === undefined) {
      platformsByInstance.set(instanceId, [platformId]);
    } else {
      platformIds.push(platformId);
    }
  }
  const platformsOf = (ids: readonly string[]): string[] =>
    sortedUnique(ids.flatMap((id) => platformsByInstance.get(id) ?? []));

  const directDependents = (node: DependencyNode, throughLinks: boolean): DependencyNode[] => {
    const occupied =
      node.resolvedPath !== null && (!node.isLink || throughLinks)
        ? [...node.locations, node.resolvedPath]
        : node.locations;
    return [...nodes.values()].filter((candidate) =>
      candidate.reliesOn.some((target) =>
        occupied.some((base) => isPathInside(base, target, input.os)),
      ),
    );
  };

  const collect = (
    instanceIds: readonly string[],
    { throughLinks = false }: DependencyQueryOptions = {},
  ): ImpactFields => {
    const selected = instanceIds.map((id) => {
      const node = nodes.get(id);
      if (node === undefined) {
        throw new Error(`unknown instance in dependency index: ${id}`);
      }
      return node;
    });
    // Breadth-first with a visited set, so symlink cycles terminate.
    const visited = new Set(selected.map((node) => node.id));
    const dependents: DependencyNode[] = [];
    const visit = (node: DependencyNode, followLink: boolean): void => {
      for (const dependent of directDependents(node, followLink)) {
        if (!visited.has(dependent.id)) {
          visited.add(dependent.id);
          dependents.push(dependent);
        }
      }
    };
    for (const node of selected) {
      visit(node, throughLinks);
    }
    // `dependents` grows while it is iterated; that is the BFS queue.
    for (const node of dependents) {
      visit(node, false);
    }

    const dependentInstanceIds = sortedUnique(dependents.map((node) => node.id));
    return {
      dependentInstanceIds,
      dependentPaths: sortedUnique(dependents.map((node) => node.lexicalPath)),
      directPlatformIds: platformsOf(instanceIds),
      indirectPlatformIds: platformsOf(dependentInstanceIds),
      allPlatformIds: platformsOf([...instanceIds, ...dependentInstanceIds]),
      unknownExternalDependents: hasUnknownExternalBoundaries,
    };
  };

  return {
    dependentsOf: (instanceId, queryOptions) => ({
      instanceId,
      ...collect([instanceId], queryOptions),
    }),
    impactOf: (instanceIds, queryOptions) => ({
      instanceIds: sortedUnique(instanceIds),
      ...collect(instanceIds, queryOptions),
    }),
    hasUnknownExternalBoundaries,
  };
}
