import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  InstanceDetailResponse,
  InstanceSkillMdResponse,
  InstanceTreeResponse,
  InstancesResponse,
  ScanResponse,
  SkillVariantDetailResponse,
  SkillVariantsResponse,
} from "../../../shared/contracts/scans.js";
import type { ProblemsResponse } from "../../../shared/contracts/problems.js";
import type { ChangesResponse, ScanHistoryResponse } from "../../../shared/contracts/changes.js";
import type {
  PromptHistoryResponse,
  PromptPreviewResponse,
  PromptRequest,
  PromptTemplatesResponse,
} from "../../../shared/contracts/prompts.js";
import { apiGet, apiSend, ApiError } from "../../api/client.js";

/** Everything derived from one snapshot invalidates together after a scan. */
export const INVENTORY_KEY = ["inventory"] as const;

export function useCurrentScanQuery() {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "current-scan"],
    queryFn: async () => {
      try {
        return await apiGet<ScanResponse>("/api/v1/scans/current");
      } catch (error) {
        if (error instanceof ApiError && error.code === "no-scan") {
          // Not an error state: the app simply has not scanned yet.
          return null;
        }
        throw error;
      }
    },
  });
}

export function useSkillVariantsQuery() {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "skill-variants"],
    queryFn: () => apiGet<SkillVariantsResponse>("/api/v1/skill-variants"),
  });
}

export function useInstancesQuery() {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "instances"],
    queryFn: () => apiGet<InstancesResponse>("/api/v1/instances"),
  });
}

export function useProblemsQuery() {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "problems"],
    queryFn: () => apiGet<ProblemsResponse>("/api/v1/problems"),
  });
}

export function useScanHistoryQuery() {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "history"],
    queryFn: () => apiGet<ScanHistoryResponse>("/api/v1/scans"),
  });
}

export function useChangesQuery(from: string, to: string) {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "changes", from, to],
    enabled: from !== "" && to !== "",
    queryFn: () =>
      apiGet<ChangesResponse>(
        `/api/v1/changes?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      ),
  });
}

export function useVariantDetailQuery(variantId: string) {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "variant", variantId],
    queryFn: () =>
      apiGet<SkillVariantDetailResponse>(`/api/v1/skill-variants/${encodeURIComponent(variantId)}`),
  });
}

export function useInstanceDetailQuery(instanceId: string) {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "instance", instanceId],
    queryFn: () =>
      apiGet<InstanceDetailResponse>(`/api/v1/instances/${encodeURIComponent(instanceId)}`),
  });
}

export function useSkillMdQuery(instanceId: string | null) {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "skill-md", instanceId],
    enabled: instanceId !== null,
    queryFn: () =>
      apiGet<InstanceSkillMdResponse>(
        `/api/v1/instances/${encodeURIComponent(instanceId ?? "")}/skill-md`,
      ),
  });
}

export function useInstanceTreeQuery(instanceId: string) {
  return useQuery({
    queryKey: [...INVENTORY_KEY, "tree", instanceId],
    queryFn: () =>
      apiGet<InstanceTreeResponse>(`/api/v1/instances/${encodeURIComponent(instanceId)}/tree`),
  });
}

export function useRunScan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiSend<ScanResponse>("POST", "/api/v1/scans"),
    onSuccess: () => {
      // A new snapshot changes every inventory view and the platform stats.
      void queryClient.invalidateQueries({ queryKey: INVENTORY_KEY });
      void queryClient.invalidateQueries({ queryKey: ["platforms"] });
    },
  });
}

export function usePromptTemplatesQuery() {
  return useQuery({
    queryKey: ["prompt-templates"],
    queryFn: () => apiGet<PromptTemplatesResponse>("/api/v1/prompt-templates"),
  });
}

export function usePromptHistoryQuery() {
  return useQuery({
    queryKey: ["prompt-history"],
    queryFn: () => apiGet<PromptHistoryResponse>("/api/v1/prompts/history"),
  });
}

export function usePromptPreview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (request: PromptRequest) => {
      const response = await apiSend<PromptPreviewResponse>(
        "POST",
        "/api/v1/prompts/preview",
        request,
      );
      if (response === undefined) {
        throw new Error("prompt preview returned no response");
      }
      return response;
    },
    onSuccess: (response) => {
      if (response.historyEntryId !== null) {
        void queryClient.invalidateQueries({ queryKey: ["prompt-history"] });
      }
    },
  });
}
