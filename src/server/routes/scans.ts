import type { FastifyInstance } from "fastify";
import type { ScanResponse, ScanSnapshot, ScanSummaryDto } from "../../shared/contracts/scans.js";
import type { ScanHistoryResponse, SnapshotDiffResponse } from "../../shared/contracts/changes.js";
import type { ServerState } from "../state.js";

export function toScanSummary(snapshot: ScanSnapshot): ScanSummaryDto {
  return {
    scanId: snapshot.scanId,
    generatedAt: snapshot.generatedAt,
    os: snapshot.os,
    homeDir: snapshot.homeDir,
    projects: snapshot.projects,
    roots: snapshot.roots,
    stats: snapshot.stats,
  };
}

export function registerScanRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/scans", async (): Promise<ScanHistoryResponse> => {
    const scans = await state.scans.listHistory();
    return {
      currentScanId: state.scans.getCurrent()?.scanId ?? null,
      scans,
    };
  });

  app.post("/api/v1/scans", async (_request, reply): Promise<void> => {
    const snapshot = await state.scans.scan();
    await reply.code(201).send({ summary: toScanSummary(snapshot) } satisfies ScanResponse);
  });

  app.get("/api/v1/scans/current", async (_request, reply): Promise<ScanResponse | undefined> => {
    const snapshot = state.scans.getCurrent();
    if (snapshot === null) {
      await reply.code(404).send({
        error: "no-scan",
        message: "no scan has been run yet; POST /api/v1/scans to run one",
      });
      return undefined;
    }
    return { summary: toScanSummary(snapshot) };
  });

  app.get<{ Params: { scanId: string } }>(
    "/api/v1/scans/:scanId",
    async (request, reply): Promise<ScanResponse | undefined> => {
      const snapshot = await state.scans.loadById(request.params.scanId);
      if (snapshot === null) {
        await reply.code(404).send({
          error: "not-found",
          message: `unknown scan: ${request.params.scanId}`,
        });
        return undefined;
      }
      return { summary: toScanSummary(snapshot) };
    },
  );

  app.get<{ Params: { scanId: string; otherScanId: string } }>(
    "/api/v1/scans/:scanId/diff/:otherScanId",
    async (request, reply): Promise<SnapshotDiffResponse | undefined> => {
      const diff = await state.scans.diff(request.params.scanId, request.params.otherScanId);
      if (diff === null) {
        await reply.code(404).send({
          error: "not-found",
          message: "one or both scan ids are unknown",
        });
        return undefined;
      }
      return { diff };
    },
  );
}
