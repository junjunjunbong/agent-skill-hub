import type { PlatformRegistry } from "../core/platform-registry/registry.js";
import type { AppContext } from "../core/storage/app-context.js";
import type { ApprovedRootStore } from "../core/storage/approved-roots.js";
import type { CustomPlatformStore } from "../core/storage/custom-platform-store.js";
import type { ProjectsManager } from "../core/storage/projects.js";
import type { PromptHistoryStore } from "../core/storage/prompt-history.js";
import type { ScanService } from "./scan-service.js";

export interface ServerState {
  context: AppContext;
  registry: PlatformRegistry;
  customStore: CustomPlatformStore;
  projects: ProjectsManager;
  approvedRoots: ApprovedRootStore;
  promptHistory: PromptHistoryStore;
  scans: ScanService;
}
