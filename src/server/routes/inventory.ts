import fs from "node:fs/promises";
import type { FastifyInstance, FastifyReply } from "fastify";
import { MAX_SKILL_MD_BYTES } from "../../core/scanner/skill-md.js";
import { resolveLiveBoundaries, safeOpenReadVerified } from "../../core/storage/boundary.js";
import type {
  InstanceDetailResponse,
  InstanceSkillMdResponse,
  InstanceTreeResponse,
  InstancesResponse,
  ScanSnapshot,
  SkillGroupsResponse,
  SkillVariantDetailResponse,
  SkillVariantsResponse,
} from "../../shared/contracts/scans.js";
import type { ServerState } from "../state.js";

/**
 * Read-only inventory endpoints over the current snapshot (plan §13.2).
 * Every lookup takes a server-issued id — no endpoint accepts a raw path
 * (plan §14.2).
 */
export function registerInventoryRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/skill-groups", async (): Promise<SkillGroupsResponse> => {
    const snapshot = state.scans.getCurrent();
    return {
      scanId: snapshot?.scanId ?? null,
      generatedAt: snapshot?.generatedAt ?? null,
      groups: snapshot?.groups ?? [],
    };
  });

  app.get("/api/v1/skill-variants", async (): Promise<SkillVariantsResponse> => {
    const snapshot = state.scans.getCurrent();
    return {
      scanId: snapshot?.scanId ?? null,
      generatedAt: snapshot?.generatedAt ?? null,
      variants: snapshot?.variants ?? [],
    };
  });

  app.get<{ Params: { variantId: string } }>(
    "/api/v1/skill-variants/:variantId",
    async (request, reply): Promise<SkillVariantDetailResponse | undefined> => {
      const snapshot = await requireSnapshot(state, reply);
      if (snapshot === null) {
        return undefined;
      }
      const indexes = state.scans.getIndexes();
      const variant = indexes?.variantById.get(request.params.variantId);
      if (variant === undefined) {
        await notFound(reply, `unknown variant: ${request.params.variantId}`);
        return undefined;
      }
      return {
        scanId: snapshot.scanId,
        variant,
        group: indexes?.groupById.get(variant.groupId) ?? null,
        instances: variant.instanceIds
          .map((instanceId) => indexes?.instanceById.get(instanceId))
          .filter((instance) => instance !== undefined),
      };
    },
  );

  app.get("/api/v1/instances", async (): Promise<InstancesResponse> => {
    const snapshot = state.scans.getCurrent();
    return {
      scanId: snapshot?.scanId ?? null,
      generatedAt: snapshot?.generatedAt ?? null,
      instances: snapshot?.instances ?? [],
      observations: snapshot?.observations ?? [],
    };
  });

  app.get<{ Params: { instanceId: string } }>(
    "/api/v1/instances/:instanceId",
    async (request, reply): Promise<InstanceDetailResponse | undefined> => {
      const snapshot = await requireSnapshot(state, reply);
      if (snapshot === null) {
        return undefined;
      }
      const indexes = state.scans.getIndexes();
      const instance = indexes?.instanceById.get(request.params.instanceId);
      if (instance === undefined) {
        await notFound(reply, `unknown instance: ${request.params.instanceId}`);
        return undefined;
      }
      const variant = indexes?.variantById.get(instance.variantId) ?? null;
      return {
        scanId: snapshot.scanId,
        instance,
        variant,
        group: variant === null ? null : (indexes?.groupById.get(variant.groupId) ?? null),
        observations: indexes?.observationsByInstance.get(instance.id) ?? [],
      };
    },
  );

  app.get<{ Params: { instanceId: string } }>(
    "/api/v1/instances/:instanceId/skill-md",
    async (request, reply): Promise<InstanceSkillMdResponse | undefined> => {
      const snapshot = await requireSnapshot(state, reply);
      if (snapshot === null) {
        return undefined;
      }
      const instance = state.scans.getIndexes()?.instanceById.get(request.params.instanceId);
      if (instance === undefined) {
        await notFound(reply, `unknown instance: ${request.params.instanceId}`);
        return undefined;
      }
      if (instance.skillMdPath === null) {
        await notFound(reply, "this instance has no SKILL.md");
        return undefined;
      }

      // Plan §14.2 + Phase 6 §3.3: verify at read time — never only at scan
      // time — against boundaries built from the live stores, not the
      // snapshot. A symlink swapped in since the scan is refused, and removing
      // a project or approved root ends access immediately (fail closed,
      // before any rescan). Another process sharing this home may have removed
      // it, hence the refresh.
      const { context } = state;
      await state.projects.refresh();
      await state.approvedRoots.refresh();
      const boundaries = await resolveLiveBoundaries({
        homeDir: context.homeDir,
        projects: state.projects.list(),
        approvedRoots: state.approvedRoots.list(),
        os: context.os,
      });
      const read = await safeOpenReadVerified(instance.skillMdPath, boundaries, context.os, {
        maxBytes: MAX_SKILL_MD_BYTES,
      });
      if (!read.allowed) {
        // Deleting a whole project removes its boundary along with the file.
        // The path is one this server issued, so saying it is gone is accurate
        // and leaks nothing.
        const refused =
          read.reason === "outside-boundary" && (await pathExists(instance.skillMdPath));
        if (refused) {
          await reply.code(403).send({
            error: "outside-approved-roots",
            message: "SKILL.md resolves outside every approved root; content not served",
          });
        } else {
          await notFound(reply, "SKILL.md no longer exists on disk; rescan to refresh");
        }
        return undefined;
      }

      return {
        instanceId: instance.id,
        path: instance.skillMdPath,
        sizeBytes: read.sizeBytes,
        truncated: read.truncated,
        content: read.content,
      };
    },
  );

  app.get<{ Params: { instanceId: string } }>(
    "/api/v1/instances/:instanceId/tree",
    async (request, reply): Promise<InstanceTreeResponse | undefined> => {
      const snapshot = await requireSnapshot(state, reply);
      if (snapshot === null) {
        return undefined;
      }
      const instance = state.scans.getIndexes()?.instanceById.get(request.params.instanceId);
      if (instance === undefined) {
        await notFound(reply, `unknown instance: ${request.params.instanceId}`);
        return undefined;
      }
      return {
        instanceId: instance.id,
        entries: snapshot.trees[instance.id] ?? [],
        truncated: instance.treeTruncated,
      };
    },
  );
}

async function requireSnapshot(
  state: ServerState,
  reply: FastifyReply,
): Promise<ScanSnapshot | null> {
  const snapshot = state.scans.getCurrent();
  if (snapshot === null) {
    await reply.code(404).send({
      error: "no-scan",
      message: "no scan has been run yet; POST /api/v1/scans to run one",
    });
  }
  return snapshot;
}

async function notFound(reply: FastifyReply, message: string): Promise<void> {
  await reply.code(404).send({ error: "not-found", message });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.realpath(target);
    return true;
  } catch {
    return false;
  }
}
