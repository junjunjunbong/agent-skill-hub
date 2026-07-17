import type { FastifyInstance, FastifyReply } from "fastify";
import { ProjectsError } from "../../core/storage/projects.js";
import type { ProjectResponse, ProjectsResponse } from "../../shared/contracts/scans.js";
import { projectInputSchema } from "../../shared/schemas/project.js";
import type { ServerState } from "../state.js";

async function sendProjectsError(reply: FastifyReply, error: ProjectsError): Promise<void> {
  const statusByCode = {
    "not-absolute": 400,
    "path-not-found": 400,
    "not-a-directory": 400,
    duplicate: 409,
    "not-found": 404,
  } as const;
  await reply.code(statusByCode[error.code]).send({ error: error.code, message: error.message });
}

export function registerProjectRoutes(app: FastifyInstance, state: ServerState): void {
  app.get("/api/v1/projects", async (): Promise<ProjectsResponse> => {
    const projects = await Promise.all(
      state.projects.list().map((record) => state.projects.toDto(record)),
    );
    return { projects };
  });

  app.post("/api/v1/projects", async (request, reply): Promise<void> => {
    const parsed = projectInputSchema.safeParse(request.body);
    if (!parsed.success) {
      await reply.code(400).send({
        error: "invalid-body",
        message: "project payload failed validation",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const record = await state.projects.add(parsed.data.path);
      const project = await state.projects.toDto(record);
      await reply.code(201).send({ project } satisfies ProjectResponse);
    } catch (error) {
      if (error instanceof ProjectsError) {
        await sendProjectsError(reply, error);
        return;
      }
      throw error;
    }
  });

  app.delete<{ Params: { projectId: string } }>(
    "/api/v1/projects/:projectId",
    async (request, reply): Promise<void> => {
      try {
        await state.projects.remove(request.params.projectId);
        await reply.code(204).send();
      } catch (error) {
        if (error instanceof ProjectsError) {
          await sendProjectsError(reply, error);
          return;
        }
        throw error;
      }
    },
  );
}
