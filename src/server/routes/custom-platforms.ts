import type { FastifyInstance, FastifyReply } from "fastify";
import {
  customPlatformInputSchema,
  customPlatformPatchSchema,
} from "../../shared/schemas/custom-platform.js";
import { PlatformRegistry, RegistryError } from "../../core/platform-registry/registry.js";
import { createSerialQueue } from "../../core/storage/atomic.js";
import type { ServerState } from "../state.js";

async function sendRegistryError(reply: FastifyReply, error: RegistryError): Promise<void> {
  const statusByCode = {
    "duplicate-id": 409,
    "not-found": 404,
    "builtin-immutable": 403,
  } as const;
  await reply.code(statusByCode[error.code]).send({ error: error.code, message: error.message });
}

const queues = new WeakMap<ServerState, ReturnType<typeof createSerialQueue>>();

function queueOf(state: ServerState): ReturnType<typeof createSerialQueue> {
  let queue = queues.get(state);
  if (queue === undefined) {
    queue = createSerialQueue();
    queues.set(state, queue);
  }
  return queue;
}

/**
 * Applies one registry change durably. It runs on a copy first and reaches the
 * live registry only once that copy is on disk, so a refused or failed change
 * leaves nothing to roll back. Changes run one at a time: each starts from the
 * outcome of the one before it, in memory and on disk alike.
 */
function commitChange<T>(
  state: ServerState,
  change: (registry: PlatformRegistry) => T,
): Promise<T> {
  const { registry, customStore } = state;
  return queueOf(state)(async () => {
    const draft = new PlatformRegistry(
      registry.listAll().filter((def) => registry.isBuiltin(def.id)),
      registry.listPersistedCustom(),
    );
    change(draft);
    await customStore.save(draft.listPersistedCustom());
    return change(registry);
  });
}

export function registerCustomPlatformRoutes(app: FastifyInstance, state: ServerState): void {
  app.post("/api/v1/custom-platforms", async (request, reply) => {
    const parsed = customPlatformInputSchema.safeParse(request.body);
    if (!parsed.success) {
      await reply.code(400).send({
        error: "invalid-body",
        message: "custom platform payload failed validation",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const created = await commitChange(state, (registry) => registry.addCustom(parsed.data));
      await reply.code(201).send({ platform: created });
    } catch (error) {
      if (error instanceof RegistryError) {
        await sendRegistryError(reply, error);
        return;
      }
      throw error;
    }
  });

  app.patch<{ Params: { platformId: string } }>(
    "/api/v1/custom-platforms/:platformId",
    async (request, reply) => {
      const parsed = customPlatformPatchSchema.safeParse(request.body);
      if (!parsed.success) {
        await reply.code(400).send({
          error: "invalid-body",
          message: "custom platform patch failed validation",
          details: parsed.error.issues,
        });
        return;
      }
      try {
        const updated = await commitChange(state, (registry) =>
          registry.updateCustom(request.params.platformId, parsed.data),
        );
        await reply.send({ platform: updated });
      } catch (error) {
        if (error instanceof RegistryError) {
          await sendRegistryError(reply, error);
          return;
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: { platformId: string } }>(
    "/api/v1/custom-platforms/:platformId",
    async (request, reply) => {
      try {
        await commitChange(state, (registry) => registry.removeCustom(request.params.platformId));
        await reply.code(204).send();
      } catch (error) {
        if (error instanceof RegistryError) {
          await sendRegistryError(reply, error);
          return;
        }
        throw error;
      }
    },
  );
}
