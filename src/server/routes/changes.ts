import type { FastifyInstance } from "fastify";
import type { ChangesResponse } from "../../shared/contracts/changes.js";
import type { ServerState } from "../state.js";

interface ChangesQuery {
  from?: string;
  to?: string;
}

/** Latest-by-default and explicit snapshot comparisons (plan §13.1/§13.4). */
export function registerChangeRoutes(app: FastifyInstance, state: ServerState): void {
  app.get<{ Querystring: ChangesQuery }>(
    "/api/v1/changes",
    async (request, reply): Promise<ChangesResponse | undefined> => {
      const { from, to } = request.query;
      if ((from === undefined) !== (to === undefined)) {
        await reply.code(400).send({
          error: "invalid-comparison",
          message: "from and to scan ids must be supplied together",
        });
        return undefined;
      }
      if (from === undefined || to === undefined) {
        return { diff: await state.scans.latestDiff() };
      }
      const diff = await state.scans.diff(from, to);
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
