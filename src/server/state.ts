import type { CatalogService } from "../core/catalog/service.js";
import type { OperationService } from "../core/operations/service.js";
import type { PlatformRegistry } from "../core/platform-registry/registry.js";
import type { PermissionPolicyStore } from "../core/policy/permissions.js";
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
  /** Optional, so a read-only state stays valid; the operation routes then answer 503. */
  operations?: OperationService;
  /** Optional for the same reason; the permission routes then answer 503. */
  permissions?: PermissionPolicyStore;
  /** Optional for the same reason; the catalog routes then answer 503. */
  catalog?: CatalogService;
}
