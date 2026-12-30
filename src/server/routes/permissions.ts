import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  MAX_GRANT_NOTE_LENGTH,
  operationPermissionSchema,
  PermissionPolicyError,
  type PermissionPolicyErrorCode,
  type PermissionPolicyStore,
} from "../../core/policy/permissions.js";
import { FileLockTimeoutError } from "../../core/storage/atomic.js";
import type {
  PermissionGrantResponse,
  PermissionsResponse,
} from "../../shared/contracts/permissions.js";
import type { ServerState } from "../state.js";

const grantBodySchema = z.strictObject({
  rootPath: z.string().min(1).max(1024),
  permissions: z.array(operationPermissionSchema).min(1).max(16),
  note: z.string().trim().max(MAX_GRANT_NOTE_LENGTH).optional(),
  confirm: z.literal(true),
});

const revokeBodySchema = z.strictObject({}).optional();

/** The alphabet has no separators, so nothing that looks like a path is accepted. */
const grantIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

export interface PermissionRevokeResponse {
  policyVersion: number;
}

const STATUS_BY_CODE: Record<PermissionPolicyErrorCode, number> = {
  "invalid-path": 400,
  "not-absolute": 400,
  "path-not-found": 400,
  "not-a-directory": 400,
  "root-too-broad": 400,
  "invalid-permissions": 400,
  "duplicate-grant": 409,
  "not-found": 404,
};

async function sendInvalidBody(reply: FastifyReply, error: z.ZodError): Promise<void> {
  await reply.code(400).send({
    error: "invalid-body",
    message: "permission payload failed validation",
    details: error.issues,
  });
}

async function sendPermissionError(reply: FastifyReply, error: unknown): Promise<void> {
  if (error instanceof FileLockTimeoutError) {
    await reply.code(409).send({
      error: "permissions-busy",
      message: "the permissions are being changed elsewhere; try again in a moment",
    });
    return;
  }
  if (error instanceof PermissionPolicyError) {
    await reply
      .code(STATUS_BY_CODE[error.code])
      .send({ error: error.code, message: error.message });
    return;
  }
  throw error;
}

/**
 * Permission grants for local operations, registered behind the session and
 * CSRF guards like every other route. Granting is, next to approving a root,
 * the only act that takes a raw path from the user, so it needs an explicit
 * confirmation. Revoking only ever takes authority away and needs none.
 */
export function registerPermissionRoutes(
  app: FastifyInstance,
  state: Pick<ServerState, "permissions">,
): void {
  /** Runs `handle` with the store and turns expected errors into responses. */
  const withPermissions = async (
    reply: FastifyReply,
    handle: (permissions: PermissionPolicyStore) => Promise<void>,
  ): Promise<void> => {
    if (state.permissions === undefined) {
      await reply.code(503).send({
        error: "permissions-unavailable",
        message: "this server was started without permission support",
      });
      return;
    }
    try {
      await handle(state.permissions);
    } catch (error) {
      await sendPermissionError(reply, error);
    }
  };

  app.get("/api/v1/permissions", (request, reply) =>
    withPermissions(reply, async (permissions) => {
      const { policy, recoveredFromCorruption } = await permissions.load();
      if (recoveredFromCorruption) {
        request.log.warn("permissions file was corrupted; backed it up and dropped every grant");
      }
      const grants = await Promise.all(policy.grants.map((grant) => permissions.toDto(grant)));
      await reply.send({
        policyVersion: policy.policyVersion,
        grants,
        recoveredFromCorruption,
      } satisfies PermissionsResponse);
    }),
  );

  app.post("/api/v1/permissions/grants", (request, reply) =>
    withPermissions(reply, async (permissions) => {
      const parsed = grantBodySchema.safeParse(request.body);
      if (!parsed.success) {
        await sendInvalidBody(reply, parsed.error);
        return;
      }
      const { rootPath, permissions: requested, note } = parsed.data;
      const { policyVersion, grant } = await permissions.grant({
        rootPath,
        permissions: requested,
        note,
      });
      await reply.code(201).send({
        policyVersion,
        grant: await permissions.toDto(grant),
      } satisfies PermissionGrantResponse);
    }),
  );

  app.delete<{ Params: { grantId: string } }>(
    "/api/v1/permissions/grants/:grantId",
    (request, reply) =>
      withPermissions(reply, async (permissions) => {
        const body = revokeBodySchema.safeParse(request.body ?? undefined);
        if (!body.success) {
          await sendInvalidBody(reply, body.error);
          return;
        }
        if (!grantIdSchema.safeParse(request.params.grantId).success) {
          throw new PermissionPolicyError("not-found", "no such permission grant");
        }
        const { policyVersion } = await permissions.revoke(request.params.grantId);
        await reply.send({ policyVersion } satisfies PermissionRevokeResponse);
      }),
  );
}
