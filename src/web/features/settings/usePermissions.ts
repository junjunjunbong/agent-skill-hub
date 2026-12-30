import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CreatePermissionGrantRequest,
  PermissionGrantResponse,
  PermissionsResponse,
} from "../../../shared/contracts/permissions.js";
import { apiGet, apiSend } from "../../api/client.js";

export const PERMISSIONS_QUERY_KEY = ["permissions"] as const;

export function usePermissionsQuery() {
  return useQuery({
    queryKey: PERMISSIONS_QUERY_KEY,
    queryFn: () => apiGet<PermissionsResponse>("/api/v1/permissions"),
  });
}

export function useCreatePermissionGrant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: CreatePermissionGrantRequest) =>
      apiSend<PermissionGrantResponse>("POST", "/api/v1/permissions/grants", request),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PERMISSIONS_QUERY_KEY }),
  });
}

export function useRevokePermissionGrant() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (grantId: string) =>
      apiSend("DELETE", `/api/v1/permissions/grants/${encodeURIComponent(grantId)}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: PERMISSIONS_QUERY_KEY }),
  });
}
