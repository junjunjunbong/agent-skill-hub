import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { ApprovedRootsError } from "../../core/storage/approved-roots.js";
import type {
  ApprovedRootResponse,
  ApprovedRootsResponse,
} from "../../shared/contracts/approved-roots.js";
import type { ServerState } from "../state.js";

const approvedRootInputSchema = z.strictObject({ path: z.string().min(1) });

async function sendApprovedRootsError(
  reply: FastifyReply,
  error: ApprovedRootsError,
): Promise<void> {
  const statusByCode = {
    "not-absolute": 400,
    "invalid-path": 400,
    "path-not-found": 400,
    "not-a-directory": 400,
    "root-too-broad": 400,
    duplicate: 409,
    "overlapping-root": 409,
    "not-found": 404,
  } as const;
  await reply.code(statusByCode[error.code]).send({ error: error.code, message: error.message });
}

/**
 * Approved extra roots (plan §13.6, Phase 6 §3.3). POST is the single
 * deliberate raw-path approval act; it is registered behind the session and
 * CSRF guards like every other mutation. Removal takes effect for reads
 * immediately and removes scan visibility from the next scan on — existing
 * snapshot files are never deleted here.
 */
export function registerApprovedRootRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/approved-roots", async (): Promise<ApprovedRootsResponse> => {
    const roots = await Promise.all(
      state.approvedRoots.list().map((record) => state.approvedRoots.toDto(record)),
    );
    return { roots };
  });

  app.post("/api/v1/approved-roots", async (request, reply): Promise<void> => {
    const parsed = approvedRootInputSchema.safeParse(request.body);
    if (!parsed.success) {
      await reply.code(400).send({
        error: "invalid-body",
        message: "approved root payload failed validation",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const record = await state.approvedRoots.add(parsed.data.path);
      const root = await state.approvedRoots.toDto(record);
      await reply.code(201).send({ root } satisfies ApprovedRootResponse);
    } catch (error) {
      if (error instanceof ApprovedRootsError) {
        await sendApprovedRootsError(reply, error);
        return;
      }
      throw error;
    }
  });

  app.delete<{ Params: { rootId: string } }>(
    "/api/v1/approved-roots/:rootId",
    async (request, reply): Promise<void> => {
      try {
        await state.approvedRoots.remove(request.params.rootId);
        await reply.code(204).send();
      } catch (error) {
        if (error instanceof ApprovedRootsError) {
          await sendApprovedRootsError(reply, error);
          return;
        }
        throw error;
      }
    },
  );
}
