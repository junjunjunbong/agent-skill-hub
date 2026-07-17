import type { FastifyInstance } from "fastify";
import { problemsResponse } from "../../core/health/problems.js";
import type { ProblemsResponse } from "../../shared/contracts/problems.js";
import type { ServerState } from "../state.js";

/** Unified snapshot health feed for the Phase 4 Problems screen. */
export function registerProblemRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/problems", async (): Promise<ProblemsResponse> =>
    problemsResponse(state.scans.getCurrent()),
  );
}
