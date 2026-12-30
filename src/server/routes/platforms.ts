import type { FastifyInstance } from "fastify";
import type {
  PlatformDetailResponse,
  PlatformsResponse,
} from "../../shared/contracts/platforms.js";
import { resolvePlatforms } from "../../core/platform-registry/resolve.js";
import type { ServerState } from "../state.js";

export function registerPlatformRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/platforms", async (): Promise<PlatformsResponse> => {
    const { platforms, scanRoots } = await resolvePlatforms(state.registry.listAll(), {
      homeDir: state.context.homeDir,
      os: state.context.os,
    });
    return {
      os: state.context.os,
      homeDir: state.context.homeDir,
      generatedAt: new Date().toISOString(),
      platforms,
      scanRoots,
      collisions: state.registry.listCollisions(),
    };
  });

  app.get<{ Params: { platformId: string } }>(
    "/api/v1/platforms/:platformId",
    async (request, reply): Promise<PlatformDetailResponse | undefined> => {
      const def = state.registry.get(request.params.platformId);
      if (def === undefined) {
        await reply.code(404).send({
          error: "not-found",
          message: `unknown platform: ${request.params.platformId}`,
        });
        return undefined;
      }
      // Peers come from the whole registry so shared-root evidence matches the list route.
      const { platforms } = await resolvePlatforms([def], {
        homeDir: state.context.homeDir,
        os: state.context.os,
        peerDefs: state.registry.listAll(),
      });
      const platform = platforms[0];
      if (platform === undefined) {
        await reply.code(500).send({ error: "internal", message: "platform resolution failed" });
        return undefined;
      }
      return {
        os: state.context.os,
        generatedAt: new Date().toISOString(),
        platform,
      };
    },
  );
}
