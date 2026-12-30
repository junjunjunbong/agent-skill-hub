import type { CatalogService } from "../core/catalog/service.js";
import { listPendingStagingDirNames, type OperationJournal } from "../core/operations/index.js";
import type { PlatformRegistry } from "../core/platform-registry/registry.js";
import { createHubManagedLookup, runScan } from "../core/scanner/scan.js";
import { SkillMdCache } from "../core/scanner/skill-md-cache.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import { diffSnapshots, historyItem } from "../core/diff/snapshots.js";
import type { AppContext } from "../core/storage/app-context.js";
import type { ApprovedRootStore } from "../core/storage/approved-roots.js";
import type { ProjectsManager } from "../core/storage/projects.js";
import type { ScanHistoryItemDto, SnapshotDiffDto } from "../shared/contracts/changes.js";
import type { ScanSnapshot } from "../shared/contracts/scans.js";
import type {
  PlatformObservationDto,
  SkillGroupDto,
  SkillInstanceDto,
  SkillVariantDto,
} from "../shared/contracts/skills.js";

export interface SnapshotIndexes {
  instanceById: Map<string, SkillInstanceDto>;
  variantById: Map<string, SkillVariantDto>;
  groupById: Map<string, SkillGroupDto>;
  observationsByInstance: Map<string, PlatformObservationDto[]>;
}

/**
 * Holds the current snapshot in memory, serializes scan runs (concurrent
 * requests share the in-flight scan instead of stacking filesystem walks),
 * and persists results through the snapshot store (plan §9.2 step 16).
 */
export class ScanService {
  private current: ScanSnapshot | null = null;
  private indexes: SnapshotIndexes | null = null;
  private running: Promise<ScanSnapshot> | null = null;
  private readonly listeners = new Set<(snapshot: ScanSnapshot) => void>();

  constructor(
    private readonly deps: {
      context: AppContext;
      registry: PlatformRegistry;
      projects: ProjectsManager;
      approvedRoots: ApprovedRootStore;
      snapshots: SnapshotStore;
      /** When supplied, it alone decides what a scan reports as hub-managed. */
      catalog?: CatalogService;
      /** When supplied, copies that an operation is still staging are not reported. */
      journal?: OperationJournal;
    },
  ) {}

  /** Loads the last persisted snapshot so a restart serves data immediately (plan §19). */
  async init(): Promise<void> {
    const persisted = await this.deps.snapshots.loadCurrent();
    if (persisted !== null) {
      this.setCurrent(persisted);
    }
  }

  getCurrent(): ScanSnapshot | null {
    return this.current;
  }

  getIndexes(): SnapshotIndexes | null {
    return this.indexes;
  }

  subscribe(listener: (snapshot: ScanSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Runs a scan. Calls while one is in flight await the same run. */
  scan(): Promise<ScanSnapshot> {
    if (this.running !== null) {
      return this.running;
    }
    const run = (async (): Promise<ScanSnapshot> => {
      try {
        await this.deps.projects.refresh();
        await this.deps.approvedRoots.refresh();
        const { catalog, context, journal } = this.deps;
        const cache = await SkillMdCache.load(context.skillMdCacheFile);
        const snapshot = await runScan({
          context,
          platformDefs: this.deps.registry.listAll(),
          projects: this.deps.projects.list(),
          approvedRoots: this.deps.approvedRoots.list(),
          cache,
          ...(catalog === undefined
            ? {}
            : { lookupHubManagedVerified: createHubManagedLookup(catalog, context.os) }),
          ...(journal === undefined
            ? {}
            : { ignoredDirNames: await listPendingStagingDirNames(journal) }),
        });
        await this.deps.snapshots.save(snapshot);
        await cache.save();
        this.setCurrent(snapshot);
        return snapshot;
      } finally {
        this.running = null;
      }
    })();
    this.running = run;
    return run;
  }

  loadById(scanId: string): Promise<ScanSnapshot | null> {
    return this.deps.snapshots.loadById(scanId);
  }

  async listHistory(): Promise<ScanHistoryItemDto[]> {
    const ids = await this.deps.snapshots.listHistory();
    const snapshots = await Promise.all(ids.map((scanId) => this.deps.snapshots.loadById(scanId)));
    return snapshots
      .filter((snapshot): snapshot is ScanSnapshot => snapshot !== null)
      .map((snapshot) => historyItem(snapshot, this.current?.scanId ?? null));
  }

  async diff(scanId: string, otherScanId: string): Promise<SnapshotDiffDto | null> {
    const [base, target] = await Promise.all([
      this.deps.snapshots.loadById(scanId),
      this.deps.snapshots.loadById(otherScanId),
    ]);
    return base === null || target === null
      ? null
      : diffSnapshots(base, target, this.current?.scanId ?? null);
  }

  /** Latest complete comparison, or null until two snapshots exist. */
  async latestDiff(): Promise<SnapshotDiffDto | null> {
    const ids = await this.deps.snapshots.listHistory();
    const targetId = ids[0];
    const baseId = ids[1];
    if (baseId === undefined || targetId === undefined) {
      return null;
    }
    return this.diff(baseId, targetId);
  }

  private setCurrent(snapshot: ScanSnapshot): void {
    const observationsByInstance = new Map<string, PlatformObservationDto[]>();
    for (const observation of snapshot.observations) {
      const list = observationsByInstance.get(observation.instanceId);
      if (list === undefined) {
        observationsByInstance.set(observation.instanceId, [observation]);
      } else {
        list.push(observation);
      }
    }
    this.current = snapshot;
    this.indexes = {
      instanceById: new Map(snapshot.instances.map((instance) => [instance.id, instance])),
      variantById: new Map(snapshot.variants.map((variant) => [variant.id, variant])),
      groupById: new Map(snapshot.groups.map((group) => [group.id, group])),
      observationsByInstance,
    };
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
