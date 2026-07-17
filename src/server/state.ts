import type { PlatformRegistry } from "../core/platform-registry/registry.js";
import type { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import type { AppContext } from "../core/storage/app-context.js";

export interface ServerState {
  context: AppContext;
  registry: PlatformRegistry;
  customStore: CustomPlatformStore;
}
