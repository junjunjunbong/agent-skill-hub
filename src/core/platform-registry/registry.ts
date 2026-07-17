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
 */
export class PlatformRegistry {
  private readonly builtin = new Map<string, PlatformDefinition>();
  private readonly custom = new Map<string, PlatformDefinition>();

  constructor(builtins: readonly PlatformDefinition[], customs: readonly PlatformDefinition[]) {
    for (const def of builtins) {
      this.builtin.set(def.id, def);
    }
    for (const def of customs) {
      if (!this.builtin.has(def.id)) {
        this.custom.set(def.id, def);
      }
    }
  }

  listAll(): PlatformDefinition[] {
    return [...this.builtin.values(), ...this.custom.values()];
  }

  listCustom(): PlatformDefinition[] {
    return [...this.custom.values()];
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
