import type { PlatformRegistryCollisionDto } from "../../shared/contracts/platforms.js";
import type { PlatformDefinition } from "../../shared/schemas/platform.js";
import type {
  CustomPlatformInput,
  CustomPlatformPatch,
} from "../../shared/schemas/custom-platform.js";

export type RegistryErrorCode = "duplicate-id" | "not-found" | "builtin-immutable";

export class RegistryError extends Error {
  constructor(
    readonly code: RegistryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

/**
 * In-memory view over built-in + user-defined platforms. Mutations only touch
 * custom platforms; persistence is handled by the caller via CustomPlatformStore.
 *
 * When a release introduces a built-in whose id a user already defined, the
 * built-in wins and the custom definition is *shadowed*: inactive, but kept and
 * reported through listCollisions() instead of being dropped.
 */
export class PlatformRegistry {
  private readonly builtin = new Map<string, PlatformDefinition>();
  /** Active custom platforms: ids that no built-in claims. */
  private readonly custom = new Map<string, PlatformDefinition>();
  /** User definitions hidden by a built-in with the same id. */
  private readonly shadowedCustom = new Map<string, PlatformDefinition>();

  constructor(builtins: readonly PlatformDefinition[], customs: readonly PlatformDefinition[]) {
    for (const def of builtins) {
      this.builtin.set(def.id, def);
    }
    for (const def of customs) {
      const target = this.builtin.has(def.id) ? this.shadowedCustom : this.custom;
      target.set(def.id, def);
    }
  }

  listAll(): PlatformDefinition[] {
    return [...this.builtin.values(), ...this.custom.values()];
  }

  /**
   * Active custom platforms only. Never pass this to CustomPlatformStore.save():
   * it omits shadowed definitions, so saving it would erase them from disk. Use
   * listPersistedCustom() for persistence.
   */
  listCustom(): PlatformDefinition[] {
    return [...this.custom.values()];
  }

  /** Custom definitions currently hidden by a built-in with the same id. */
  listShadowedCustom(): PlatformDefinition[] {
    return [...this.shadowedCustom.values()];
  }

  /** Every user-defined platform, active and shadowed: the list to write to disk. */
  listPersistedCustom(): PlatformDefinition[] {
    return [...this.custom.values(), ...this.shadowedCustom.values()];
  }

  listCollisions(): PlatformRegistryCollisionDto[] {
    const collisions: PlatformRegistryCollisionDto[] = [];
    for (const custom of this.shadowedCustom.values()) {
      const builtin = this.builtin.get(custom.id);
      if (builtin !== undefined) {
        collisions.push({
          id: custom.id,
          customDisplayName: custom.displayName,
          builtinDisplayName: builtin.displayName,
          reason: "builtin-shadowed-custom",
        });
      }
    }
    return collisions;
  }

  get(id: string): PlatformDefinition | undefined {
    return this.builtin.get(id) ?? this.custom.get(id);
  }

  isBuiltin(id: string): boolean {
    return this.builtin.has(id);
  }

  addCustom(input: CustomPlatformInput): PlatformDefinition {
    if (this.builtin.has(input.id) || this.custom.has(input.id)) {
      throw new RegistryError("duplicate-id", `platform id already exists: ${input.id}`);
    }
    const def: PlatformDefinition = {
      id: input.id,
      displayName: input.displayName,
      category: "custom",
      globalRootCandidates: input.globalRootCandidates,
      projectRootPatterns: input.projectRootPatterns,
      detectionSignals: [],
      enabledByDefault: input.enabledByDefault,
    };
    this.custom.set(def.id, def);
    return def;
  }

  updateCustom(id: string, patch: CustomPlatformPatch): PlatformDefinition {
    if (this.builtin.has(id)) {
      throw new RegistryError("builtin-immutable", `builtin platforms are read-only: ${id}`);
    }
    const existing = this.custom.get(id);
    if (existing === undefined) {
      throw new RegistryError("not-found", `custom platform not found: ${id}`);
    }
    const updated: PlatformDefinition = {
      ...existing,
      ...(patch.displayName === undefined ? {} : { displayName: patch.displayName }),
      ...(patch.globalRootCandidates === undefined
        ? {}
        : { globalRootCandidates: patch.globalRootCandidates }),
      ...(patch.projectRootPatterns === undefined
        ? {}
        : { projectRootPatterns: patch.projectRootPatterns }),
      ...(patch.enabledByDefault === undefined ? {} : { enabledByDefault: patch.enabledByDefault }),
    };
    this.custom.set(id, updated);
    return updated;
  }

  removeCustom(id: string): void {
    if (this.builtin.has(id)) {
      throw new RegistryError("builtin-immutable", `builtin platforms are read-only: ${id}`);
    }
    if (!this.custom.delete(id)) {
      throw new RegistryError("not-found", `custom platform not found: ${id}`);
    }
  }
}
