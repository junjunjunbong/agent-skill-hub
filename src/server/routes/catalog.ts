import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { MAX_LABEL_CHARS, MAX_NOTE_CHARS, MAX_SLUG_CHARS } from "../../core/catalog/adopt.js";
import {
  CatalogServiceError,
  type CatalogService,
  type CatalogServiceErrorCode,
} from "../../core/catalog/service.js";
import { FileLockTimeoutError } from "../../core/storage/atomic.js";
import type {
  CatalogAcceptCurrentResult,
  CatalogForgetInstallationResult,
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogImportResult,
  CatalogListResponse,
  CatalogRevisionDto,
  CatalogRevisionManifestDto,
  CatalogSkillDetailDto,
  CatalogSkillDto,
  CatalogVerifyResult,
} from "../../shared/contracts/catalog.js";
import type { ServerState } from "../state.js";
import { issuedIdSchema } from "./operations.js";

const importBodySchema = z.strictObject({
  instanceId: issuedIdSchema,
  skillId: issuedIdSchema.optional(),
  slug: z.string().min(1).max(MAX_SLUG_CHARS).optional(),
  displayName: z.string().min(1).max(MAX_LABEL_CHARS).optional(),
  note: z.string().max(MAX_NOTE_CHARS).optional(),
  confirm: z.literal(true),
});

/** Without `installationIds` every managed installation is checked. */
const verifyBodySchema = z
  .strictObject({ installationIds: z.array(issuedIdSchema).max(1_000).optional() })
  .optional();

const retireBodySchema = z.strictObject({ confirm: z.literal(true) });

const forgetBodySchema = z.strictObject({ confirm: z.literal(true) });

const acceptCurrentBodySchema = z.strictObject({
  note: z.string().max(MAX_NOTE_CHARS).optional(),
  confirm: z.literal(true),
});

const fsckBodySchema = z.strictObject({}).optional();

export interface CatalogRevisionResponse {
  revision: CatalogRevisionDto;
  manifest: CatalogRevisionManifestDto;
}

/**
 * 400 is a request that can never work, 403 a refusal by policy, 404 an unknown
 * id, 503 a catalog that cannot be used at all. Everything else is 409: the
 * request is fine, but the package, the catalog or the disk is in its way.
 */
const STATUS_BY_CODE: Record<CatalogServiceErrorCode, number> = {
  "confirm-required": 400,
  "unsupported-instance": 400,
  "permission-denied": 403,
  "protected-source": 403,
  "outside-boundary": 403,
  "source-overlaps-catalog": 403,
  "instance-not-found": 404,
  "skill-not-found": 404,
  "revision-not-found": 404,
  "installation-not-found": 404,
  "catalog-unavailable": 503,

  "catalog-suspended": 409,
  "operation-pending": 409,
  "catalog-busy": 409,
  "instance-changed": 409,
  "skill-retired": 409,
  "revision-skill-mismatch": 409,
  "duplicate-revision": 409,
  "installation-exists": 409,
  "invalid-object-ref": 409,
  "event-detail-too-large": 409,
  "corrupt-row": 409,
  "source-not-found": 409,
  "source-not-directory": 409,
  "rejected-directory": 409,
  "internal-symlink": 409,
  "special-file": 409,
  unreadable: 409,
  "max-bytes-exceeded": 409,
  "max-entries-exceeded": 409,
  "max-depth-exceeded": 409,
  "changed-during-import": 409,
  "unportable-package": 409,
  "incomplete-package": 409,
  "missing-skill-md": 409,
  "destination-invalid": 409,
  "destination-exists": 409,
  "digest-mismatch": 409,
  "invalid-digest": 409,
  "object-missing": 409,
  "object-corrupt": 409,
  "manifest-missing": 409,
  "manifest-corrupt": 409,
  "manifest-invalid": 409,
};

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
    message: "catalog payload failed validation",
    details: parsed.error.issues,
  });
  return null;
}

async function sendCatalogError(reply: FastifyReply, error: unknown): Promise<void> {
  if (error instanceof FileLockTimeoutError) {
    await reply.code(409).send({
      error: "catalog-busy",
      message: "the skill catalog is being changed elsewhere; try again in a moment",
    });
    return;
  }
  if (error instanceof CatalogServiceError) {
    await reply
      .code(STATUS_BY_CODE[error.code])
      .send({ error: error.code, message: error.message });
    return;
  }
  throw error;
}

const UNKNOWN_ID_MESSAGES = {
  "skill-not-found": "no such skill",
  "revision-not-found": "no such revision",
  "installation-not-found": "no such managed installation",
} as const;

/** An id from the URL. One that was never issued is unknown, not malformed. */
function requireId(id: string, code: keyof typeof UNKNOWN_ID_MESSAGES): string {
  if (!issuedIdSchema.safeParse(id).success) {
    throw new CatalogServiceError(code, UNKNOWN_ID_MESSAGES[code]);
  }
  return id;
}

/**
 * The managed skill catalog (Phase 8), registered behind the session and CSRF
 * guards like every other route. Clients name everything by an issued id, never
 * by path: what is imported is an instance of the current scan. Importing,
 * retiring, accepting and forgetting take an explicit confirmation. Installing a
 * revision is not done here but through the operation routes.
 */
export function registerCatalogRoutes(
  app: FastifyInstance,
  state: Pick<ServerState, "catalog">,
): void {
  /** Runs `handle` with the service and turns expected errors into responses. */
  const withCatalog = async (
    reply: FastifyReply,
    handle: (catalog: CatalogService) => Promise<void>,
  ): Promise<void> => {
    if (state.catalog === undefined) {
      await reply.code(503).send({
        error: "catalog-unavailable",
        message: "this server was started without catalog support",
      });
      return;
    }
    try {
      await handle(state.catalog);
    } catch (error) {
      await sendCatalogError(reply, error);
    }
  };

  app.get("/api/v1/catalog/health", (_request, reply) =>
    withCatalog(reply, async (catalog) => {
      await reply.send((await catalog.getHealth()) satisfies CatalogHealthDto);
    }),
  );

  app.get("/api/v1/catalog/skills", (_request, reply) =>
    withCatalog(reply, async (catalog) => {
      await reply.send((await catalog.listSkills()) satisfies CatalogListResponse);
    }),
  );

  app.get<{ Params: { skillId: string } }>("/api/v1/catalog/skills/:skillId", (request, reply) =>
    withCatalog(reply, async (catalog) => {
      const skillId = requireId(request.params.skillId, "skill-not-found");
      await reply.send((await catalog.getSkillDetail(skillId)) satisfies CatalogSkillDetailDto);
    }),
  );

  app.get<{ Params: { revisionId: string } }>(
    "/api/v1/catalog/revisions/:revisionId",
    (request, reply) =>
      withCatalog(reply, async (catalog) => {
        const revisionId = requireId(request.params.revisionId, "revision-not-found");
        await reply.send(
          (await catalog.getRevisionDetail(revisionId)) satisfies CatalogRevisionResponse,
        );
      }),
  );

  app.post("/api/v1/catalog/import", (request, reply) =>
    withCatalog(reply, async (catalog) => {
      const body = await parseBody(importBodySchema, request.body, reply);
      if (body !== null) {
        const imported = await catalog.importFromInstance(body.data);
        await reply.code(201).send(imported satisfies CatalogImportResult);
      }
    }),
  );

  app.post("/api/v1/catalog/installations/verify", (request, reply) =>
    withCatalog(reply, async (catalog) => {
      const body = await parseBody(verifyBodySchema, request.body, reply);
      if (body !== null) {
        await reply.send(
          (await catalog.verifyInstallations(body.data)) satisfies CatalogVerifyResult,
        );
      }
    }),
  );

  app.post<{ Params: { installationId: string } }>(
    "/api/v1/catalog/installations/:installationId/forget",
    (request, reply) =>
      withCatalog(reply, async (catalog) => {
        const body = await parseBody(forgetBodySchema, request.body, reply);
        if (body !== null) {
          const installationId = requireId(request.params.installationId, "installation-not-found");
          const forgotten = await catalog.forgetInstallation({ installationId, ...body.data });
          await reply.send(forgotten satisfies CatalogForgetInstallationResult);
        }
      }),
  );

  app.post<{ Params: { installationId: string } }>(
    "/api/v1/catalog/installations/:installationId/accept-current",
    (request, reply) =>
      withCatalog(reply, async (catalog) => {
        const body = await parseBody(acceptCurrentBodySchema, request.body, reply);
        if (body !== null) {
          const installationId = requireId(request.params.installationId, "installation-not-found");
          const accepted = await catalog.acceptCurrentContent({ installationId, ...body.data });
          await reply.send(accepted satisfies CatalogAcceptCurrentResult);
        }
      }),
  );

  app.post<{ Params: { skillId: string } }>(
    "/api/v1/catalog/skills/:skillId/retire",
    (request, reply) =>
      withCatalog(reply, async (catalog) => {
        const body = await parseBody(retireBodySchema, request.body, reply);
        if (body !== null) {
          const skillId = requireId(request.params.skillId, "skill-not-found");
          const { confirm } = body.data;
          await reply.send(
            (await catalog.retireSkill({ skillId, confirm })) satisfies CatalogSkillDto,
          );
        }
      }),
  );

  // Also works on a suspended catalog, which is when it is needed most.
  app.post("/api/v1/catalog/fsck", (request, reply) =>
    withCatalog(reply, async (catalog) => {
      if ((await parseBody(fsckBodySchema, request.body, reply)) !== null) {
        await reply.send((await catalog.runFsck()) satisfies CatalogFsckReportDto);
      }
    }),
  );
}
