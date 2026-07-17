import type { FastifyInstance, FastifyReply } from "fastify";
import {
  customPlatformInputSchema,
  customPlatformPatchSchema,
} from "../../shared/schemas/custom-platform.js";
import { RegistryError } from "../../core/platform-registry/registry.js";
import type { ServerState } from "../state.js";

async function sendRegistryError(reply: FastifyReply, error: RegistryError): Promise<void> {
  const statusByCode = {
    "duplicate-id": 409,
    "not-found": 404,
    "builtin-immutable": 403,
  } as const;
  await reply.code(statusByCode[error.code]).send({ error: error.code, message: error.message });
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
      const created = state.registry.addCustom(parsed.data);
      await state.customStore.save(state.registry.listCustom());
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
        const updated = state.registry.updateCustom(request.params.platformId, parsed.data);
        await state.customStore.save(state.registry.listCustom());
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
        state.registry.removeCustom(request.params.platformId);
        await state.customStore.save(state.registry.listCustom());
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
