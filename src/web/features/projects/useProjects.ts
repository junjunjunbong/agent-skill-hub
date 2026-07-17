import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProjectResponse, ProjectsResponse } from "../../../shared/contracts/scans.js";
import { apiGet, apiSend } from "../../api/client.js";

export const PROJECTS_QUERY_KEY = ["projects"] as const;

export function useProjectsQuery() {
  return useQuery({
    queryKey: PROJECTS_QUERY_KEY,
    queryFn: () => apiGet<ProjectsResponse>("/api/v1/projects"),
  });
}

export function useAddProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (path: string) => apiSend<ProjectResponse>("POST", "/api/v1/projects", { path }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY }),
  });
}

export function useRemoveProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (projectId: string) =>
      apiSend("DELETE", `/api/v1/projects/${encodeURIComponent(projectId)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY }),
  });
}
