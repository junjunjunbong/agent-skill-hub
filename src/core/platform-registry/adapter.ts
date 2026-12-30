import type { OperationItemPlan, OperationKind } from "../../shared/contracts/operations.js";
import type { PlatformDto, ScanRootDto } from "../../shared/contracts/platforms.js";
import type { TreeDigestResult } from "../../shared/contracts/skills.js";
import type { PlatformDefinition } from "../../shared/schemas/platform.js";
import { SHARED_ROOT_GROUPS } from "./builtin-platforms.data.js";
import { resolvePlatforms, type ResolveContext } from "./resolve.js";

/**
 * Boundary between declarative registry data and trusted runtime code.
 *
 * A PlatformDefinition is plain data: it names candidate directories and can
 * come from a user's config file. A PlatformAdapter is code shipped with this
 * app. Nothing in a definition can select, load, or configure executable
 * behavior, so a custom platform can never run JavaScript or a shell command.
 *
 * Adapters describe work; they never touch the filesystem to change it. A
 * planned operation is typed data for the shared executor to enforce.
 */
export interface PlatformCapabilities {
  supportsSymlinks: boolean | "unknown";
  nativeDisableSupport: boolean | "unknown";
  supportsProjectRoots: boolean;
  /** True when at least one global candidate is a known cross-tool root. */
  supportsSharedRoots: boolean;
  /** True when the adapter only observes and plans no changes. */
  readOnlyByDefault: boolean;
}

export interface PlatformDiscoveryResult {
  platform: PlatformDto;
  scanRoots: ScanRootDto[];
}

export interface PackageValidationIssue {
  code: "missing-skill-md" | "unsafe-path" | "incomplete-manifest";
  message: string;
}

export interface PackageValidationResult {
  valid: boolean;
  issues: PackageValidationIssue[];
}

/** What a caller wants done. Targets are server-issued ids, never raw paths. */
export interface PlatformOperationIntent {
  kind: OperationKind;
  instanceIds: readonly string[];
}

export type PlatformOperationPlanResult =
  { supported: true; items: OperationItemPlan[] } | { supported: false; reason: string };

export interface PlatformAdapter {
  readonly id: string;
  capabilities(): PlatformCapabilities;
  discover(ctx: ResolveContext): Promise<PlatformDiscoveryResult>;
  validatePackage(manifest: TreeDigestResult): PackageValidationResult;
  planOperation(intent: PlatformOperationIntent): PlatformOperationPlanResult;
}

const SHARED_ROOT_TEMPLATES: ReadonlySet<string> = new Set(
  SHARED_ROOT_GROUPS.map((group) => group.template),
);

function isUnsafeRelativePath(value: string): boolean {
  return (
    value.length === 0 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /^[A-Za-z]:/.test(value) ||
    value.split("/").includes("..")
  );
}

/** Read-only adapter for any definition, built-in or custom: discovery and structural checks. */
export class DeclarativePlatformAdapter implements PlatformAdapter {
  readonly id: string;

  constructor(private readonly definition: PlatformDefinition) {
    this.id = definition.id;
  }

  capabilities(): PlatformCapabilities {
    const def = this.definition;
    return {
      supportsSymlinks: def.supportsSymlinks ?? "unknown",
      nativeDisableSupport: def.nativeDisableSupport ?? "unknown",
      supportsProjectRoots: def.projectRootPatterns.length > 0,
      supportsSharedRoots: def.globalRootCandidates.some((candidate) =>
        SHARED_ROOT_TEMPLATES.has(candidate.path),
      ),
      readOnlyByDefault: true,
    };
  }

  async discover(ctx: ResolveContext): Promise<PlatformDiscoveryResult> {
    const { platforms, scanRoots } = await resolvePlatforms([this.definition], ctx);
    const platform = platforms[0];
    if (platform === undefined) {
      throw new Error(`platform resolution returned no result: ${this.id}`);
    }
    return { platform, scanRoots };
  }

  /** Product-independent checks only; a declarative entry knows no product rules. */
  validatePackage(manifest: TreeDigestResult): PackageValidationResult {
    const issues: PackageValidationIssue[] = [];
    if (!manifest.complete) {
      const detail = manifest.incompleteReasons.join("; ");
      issues.push({
        code: "incomplete-manifest",
        message: `package content was not fully hashed${detail === "" ? "" : `: ${detail}`}`,
      });
    }
    if (!manifest.entries.some((entry) => entry.path === "SKILL.md")) {
      issues.push({ code: "missing-skill-md", message: "package has no SKILL.md at its root" });
    }
    for (const entry of manifest.entries) {
      if (isUnsafeRelativePath(entry.path)) {
        issues.push({
          code: "unsafe-path",
          message: `package entry escapes the skill directory: ${JSON.stringify(entry.path)}`,
        });
      }
    }
    return { valid: issues.length === 0, issues };
  }

  /** Always refuses: an explicit "unsupported" beats a plan nobody verified. */
  planOperation(intent: PlatformOperationIntent): PlatformOperationPlanResult {
    return {
      supported: false,
      reason: `${this.definition.displayName} has no trusted adapter, so "${intent.kind}" cannot be planned; it is discovery-only`,
    };
  }
}

/** The part of PlatformRegistry that adapter lookup depends on. */
export interface PlatformLookup {
  get(id: string): PlatformDefinition | undefined;
  isBuiltin(id: string): boolean;
}

/**
 * Finds the adapter for a platform id. Trusted adapters are passed in by app
 * code and may only claim built-in ids; everything else, including every custom
 * platform, falls back to a DeclarativePlatformAdapter.
 */
export class AdapterRegistry {
  private readonly trusted = new Map<string, PlatformAdapter>();

  constructor(
    private readonly platforms: PlatformLookup,
    trustedAdapters: Iterable<PlatformAdapter> = [],
  ) {
    for (const adapter of trustedAdapters) {
      if (!platforms.isBuiltin(adapter.id)) {
        throw new Error(`trusted adapters require a built-in platform id: ${adapter.id}`);
      }
      if (this.trusted.has(adapter.id)) {
        throw new Error(`duplicate trusted adapter: ${adapter.id}`);
      }
      this.trusted.set(adapter.id, adapter);
    }
  }

  isTrusted(id: string): boolean {
    return this.trusted.has(id);
  }

  /** Undefined for an unknown platform id. Fallbacks always see the latest definition. */
  get(id: string): PlatformAdapter | undefined {
    const trusted = this.trusted.get(id);
    if (trusted !== undefined) {
      return trusted;
    }
    const definition = this.platforms.get(id);
    return definition === undefined ? undefined : new DeclarativePlatformAdapter(definition);
  }
}
