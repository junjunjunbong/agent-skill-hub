import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  PlatformDetailResponse,
  PlatformsResponse,
} from "../../../shared/contracts/platforms.js";
import { apiGet, apiSend } from "../../api/client.js";

export const PLATFORMS_QUERY_KEY = ["platforms"] as const;

export function usePlatformsQuery() {
  return useQuery({
    queryKey: PLATFORMS_QUERY_KEY,
    queryFn: () => apiGet<PlatformsResponse>("/api/v1/platforms"),
  });
}

export function usePlatformDetailQuery(platformId: string) {
  return useQuery({
    queryKey: [...PLATFORMS_QUERY_KEY, platformId],
    queryFn: () =>
      apiGet<PlatformDetailResponse>(`/api/v1/platforms/${encodeURIComponent(platformId)}`),
  });
}

export interface CreateCustomPlatformBody {
  id: string;
  displayName: string;
  globalRootCandidates: { path: string; os: ("darwin" | "linux" | "win32")[]; priority: number }[];
  projectRootPatterns: string[];
}

export function useCreateCustomPlatform() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateCustomPlatformBody) =>
      apiSend("POST", "/api/v1/custom-platforms", body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PLATFORMS_QUERY_KEY }),
  });
}

export function useDeleteCustomPlatform() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (platformId: string) =>
      apiSend("DELETE", `/api/v1/custom-platforms/${encodeURIComponent(platformId)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PLATFORMS_QUERY_KEY }),
  });
}
