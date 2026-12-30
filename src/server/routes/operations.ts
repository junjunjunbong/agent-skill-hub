import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { JournalError } from "../../core/operations/journal.js";
import { OperationServiceError, type OperationService } from "../../core/operations/service.js";
import type { RecoveryResult } from "../../core/operations/executor.js";
import { FileLockTimeoutError } from "../../core/storage/atomic.js";
import type {
  JournalRecord,
  OperationExecutionResult,
  OperationPlan,
  RecoveryReport,
} from "../../shared/contracts/operations.js";
import type { ServerState } from "../state.js";

/**
 * Ids issued by the server. The alphabet has no separators, so nothing that
 * looks like a path is accepted even where an id is expected.
 */
export const issuedIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

/**
 * Where below a root named by id something is installed. Whatever could lead out
 * of that root is no valid request; names that are merely not portable are left
 * to the planner, whose blocker says what is wrong with them.
 */
const relativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !/^(?:\/|[a-z]:)/i.test(value) &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value.split("/").includes(".."),
    "must be a relative path with / between names and without ..",
  );

const planBodySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.enum(["archive", "unlink-symlink", "remove-broken-symlink"]),
    selectedInstanceIds: z.array(issuedIdSchema).min(1).max(100),
    dryRunOnly: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("restore"),
    restoreOperationId: issuedIdSchema,
    restoreItemIds: z.array(issuedIdSchema).min(1).max(100).optional(),
    dryRunOnly: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("deploy-managed"),
    skillId: issuedIdSchema,
    revisionId: issuedIdSchema,
    targetRootId: issuedIdSchema,
    relativePath: relativePathSchema,
    writeMarker: z.boolean().optional(),
    platformId: issuedIdSchema.optional(),
    dryRunOnly: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("update-managed"),
    installationId: issuedIdSchema,
    revisionId: issuedIdSchema,
    writeMarker: z.boolean().optional(),
    dryRunOnly: z.boolean().optional(),
  }),
]);

const applyBodySchema = z.strictObject({
  planId: issuedIdSchema,
  expectedPlanDigest: z.string().min(1).max(128),
  confirm: z.literal(true),
});

/** Undoing an operation changes the disk as much as applying it did. */
const rollbackBodySchema = z.strictObject({ confirm: z.literal(true) });

const quarantineBodySchema = z.strictObject({
  /** One of the `corruptedFiles` of the journal health, never a path. */
  fileName: z.string().min(1),
  confirm: z.literal(true),
});

/** Recovery can put the previous version of an interrupted update back. */
const recoverBodySchema = z.strictObject({ confirm: z.literal(true) });

export interface OperationPlanResponse {
  plan: OperationPlan;
}

export interface OperationJournalResponse {
  health: RecoveryReport;
  records: JournalRecord[];
}

export interface JournalQuarantineResponse {
  /** Where the corrupted record was moved; its content is kept. */
  quarantinedPath: string;
}

/** Codes for something the client named that does not exist. */
const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "plan-not-found",
  "operation-not-found",
  "not-a-corrupt-file",
]);

/** 503 as in the catalog routes: nothing is wrong with the request or its target. */
function statusOf(code: string | undefined): number {
  return code === "catalog-unavailable" ? 503 : 409;
}

/** Sends the 400 itself and returns null when the body does not match. */
async function parseBody<T>(
  schema: z.ZodType<T>,
  body: unknown,
  reply: FastifyReply,
): Promise<{ data: T } | null> {
  const parsed = schema.safeParse(body ?? undefined);
  if (parsed.success) {
    return { data: parsed.data };
  }
  await reply.code(400).send({
    error: "invalid-body",
    message: "operation payload failed validation",
    details: parsed.error.issues,
  });
  return null;
}

/** 200 only when the operation reached its goal; the full result is sent either way. */
async function sendResult(
  reply: FastifyReply,
  result: OperationExecutionResult,
  goal: OperationExecutionResult["state"],
): Promise<void> {
  if (result.state === goal) {
    await reply.send(result);
    return;
  }
  const [first] = result.errors;
  await reply.code(statusOf(first?.code)).send({
    error: first?.code ?? "operation-failed",
    message: first?.message ?? `the operation ended as ${result.state}`,
    result,
  });
}

async function sendOperationError(reply: FastifyReply, error: unknown): Promise<void> {
  if (error instanceof FileLockTimeoutError) {
    await reply.code(409).send({
      error: "operation-in-progress",
      message: "another operation is still running; try again when it has finished",
    });
    return;
  }
  if (error instanceof OperationServiceError || error instanceof JournalError) {
    await reply
      .code(NOT_FOUND_CODES.has(error.code) ? 404 : statusOf(error.code))
      .send({ error: error.code, message: error.message });
    return;
  }
  throw error;
}

/**
 * Safe local operations (plan §17 Phase 7), registered behind the session and
 * CSRF guards like every other route. Clients name targets only by id, plus, to
 * install a catalog revision, a checked path below a root named by id: a plan is
 * made from server-side state, and applying it takes its exact digest plus
 * an explicit confirmation. Rolling back and recovering take the same
 * confirmation.
 */
export function registerOperationRoutes(
  app: FastifyInstance,
  state: Pick<ServerState, "operations">,
): void {
  /** Runs `handle` with the service and turns expected errors into responses. */
  const withOperations = async (
    reply: FastifyReply,
    handle: (operations: OperationService) => Promise<void>,
  ): Promise<void> => {
    if (state.operations === undefined) {
      await reply.code(503).send({
        error: "operations-unavailable",
        message: "this server was started without operation support",
      });
      return;
    }
    try {
      await handle(state.operations);
    } catch (error) {
      await sendOperationError(reply, error);
    }
  };

  app.post("/api/v1/operations/plan", (request, reply) =>
    withOperations(reply, async (operations) => {
      const body = await parseBody(planBodySchema, request.body, reply);
      if (body !== null) {
        const plan = await operations.plan(body.data);
        await reply.code(201).send({ plan } satisfies OperationPlanResponse);
      }
    }),
  );

  app.get<{ Params: { planId: string } }>("/api/v1/operations/plans/:planId", (request, reply) =>
    withOperations(reply, async (operations) => {
      const plan = operations.getPlan(request.params.planId);
      if (plan === null) {
        await reply.code(404).send({ error: "plan-not-found", message: "no such plan" });
        return;
      }
      await reply.send({ plan } satisfies OperationPlanResponse);
    }),
  );

  app.post("/api/v1/operations/apply", (request, reply) =>
    withOperations(reply, async (operations) => {
      const body = await parseBody(applyBodySchema, request.body, reply);
      if (body !== null) {
        await sendResult(reply, await operations.apply(body.data), "COMMITTED");
      }
    }),
  );

  app.post<{ Params: { operationId: string } }>(
    "/api/v1/operations/:operationId/rollback",
    (request, reply) =>
      withOperations(reply, async (operations) => {
        if ((await parseBody(rollbackBodySchema, request.body, reply)) === null) {
          return;
        }
        if (!issuedIdSchema.safeParse(request.params.operationId).success) {
          await reply
            .code(404)
            .send({ error: "operation-not-found", message: "no such operation" });
          return;
        }
        await sendResult(
          reply,
          await operations.rollback(request.params.operationId),
          "ROLLED_BACK",
        );
      }),
  );

  app.get("/api/v1/operations/journal", (_request, reply) =>
    withOperations(reply, async (operations) => {
      const [health, records] = [await operations.journalHealth(), await operations.listJournal()];
      await reply.send({ health, records } satisfies OperationJournalResponse);
    }),
  );

  // The only way to resolve a corrupted record, which suspends every operation.
  // The name has to be one the journal reports as corrupted, so neither a
  // healthy record nor a file elsewhere can be moved.
  app.post("/api/v1/operations/journal/quarantine", (request, reply) =>
    withOperations(reply, async (operations) => {
      const body = await parseBody(quarantineBodySchema, request.body, reply);
      if (body !== null) {
        const quarantinedPath = await operations.quarantineCorrupt(body.data.fileName);
        await reply.send({ quarantinedPath } satisfies JournalQuarantineResponse);
      }
    }),
  );

  app.post("/api/v1/operations/recover", (request, reply) =>
    withOperations(reply, async (operations) => {
      if ((await parseBody(recoverBodySchema, request.body, reply)) !== null) {
        await reply.send((await operations.recover()) satisfies RecoveryResult);
      }
    }),
  );
}
