import type { PlatformRegistry } from "../core/platform-registry/registry.js";
import { runScan } from "../core/scanner/scan.js";
import { SkillMdCache } from "../core/scanner/skill-md-cache.js";
import type { SnapshotStore } from "../core/snapshots/store.js";
import type { AppContext } from "../core/storage/app-context.js";
import type { ProjectsManager } from "../core/storage/projects.js";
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

  constructor(
    private readonly deps: {
      context: AppContext;
      registry: PlatformRegistry;
      projects: ProjectsManager;
      snapshots: SnapshotStore;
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

  /** Runs a scan. Calls while one is in flight await the same run. */
  scan(): Promise<ScanSnapshot> {
    if (this.running !== null) {
      return this.running;
    }
    const run = (async (): Promise<ScanSnapshot> => {
      try {
        const cache = await SkillMdCache.load(this.deps.context.skillMdCacheFile);
        const snapshot = await runScan({
          context: this.deps.context,
          platformDefs: this.deps.registry.listAll(),
          projects: this.deps.projects.list(),
          cache,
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
  }
}
