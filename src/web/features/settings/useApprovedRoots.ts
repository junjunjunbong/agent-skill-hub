import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  ApprovedRootResponse,
  ApprovedRootsResponse,
} from "../../../shared/contracts/approved-roots.js";
import { apiGet, apiSend } from "../../api/client.js";

export const APPROVED_ROOTS_QUERY_KEY = ["approved-roots"] as const;

export function useApprovedRootsQuery() {
  return useQuery({
    queryKey: APPROVED_ROOTS_QUERY_KEY,
    queryFn: () => apiGet<ApprovedRootsResponse>("/api/v1/approved-roots"),
  });
}

export function useAddApprovedRoot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (path: string) =>
      apiSend<ApprovedRootResponse>("POST", "/api/v1/approved-roots", { path }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: APPROVED_ROOTS_QUERY_KEY }),
  });
}

export function useRemoveApprovedRoot() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (rootId: string) =>
      apiSend("DELETE", `/api/v1/approved-roots/${encodeURIComponent(rootId)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: APPROVED_ROOTS_QUERY_KEY }),
  });
}
