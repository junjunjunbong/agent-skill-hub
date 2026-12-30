import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CatalogAcceptCurrentRequest,
  CatalogAcceptCurrentResult,
  CatalogForgetInstallationResult,
  CatalogFsckReportDto,
  CatalogHealthDto,
  CatalogImportRequest,
  CatalogImportResult,
  CatalogListResponse,
  CatalogRevisionDto,
  CatalogRevisionManifestDto,
  CatalogSkillDetailDto,
  CatalogSkillDto,
  CatalogVerifyResult,
} from "../../../shared/contracts/catalog.js";
import { apiGet, apiSend } from "../../api/client.js";

const CATALOG_API = "/api/v1/catalog";

export const CATALOG_SKILLS_KEY = ["catalog", "skills"] as const;
export const CATALOG_HEALTH_KEY = ["catalog", "health"] as const;
const CATALOG_SKILL_DETAILS_KEY = ["catalog", "skill"] as const;

export function catalogSkillKey(skillId: string) {
  return [...CATALOG_SKILL_DETAILS_KEY, skillId] as const;
}

export function catalogRevisionKey(revisionId: string | null) {
  return ["catalog", "revision", revisionId] as const;
}

/** Everything a catalog change can affect. Revisions are immutable, so they are not listed. */
const MUTABLE_KEYS = [CATALOG_SKILLS_KEY, CATALOG_HEALTH_KEY, CATALOG_SKILL_DETAILS_KEY];

export interface CatalogRevisionDetail {
  revision: CatalogRevisionDto;
  manifest: CatalogRevisionManifestDto;
}

export function useCatalogSkillsQuery() {
  return useQuery({
    queryKey: CATALOG_SKILLS_KEY,
    queryFn: () => apiGet<CatalogListResponse>(`${CATALOG_API}/skills`),
  });
}

export function useCatalogHealthQuery() {
  return useQuery({
    queryKey: CATALOG_HEALTH_KEY,
    queryFn: () => apiGet<CatalogHealthDto>(`${CATALOG_API}/health`),
  });
}

export function useCatalogSkillDetailQuery(skillId: string) {
  return useQuery({
    queryKey: catalogSkillKey(skillId),
    queryFn: () =>
      apiGet<CatalogSkillDetailDto>(`${CATALOG_API}/skills/${encodeURIComponent(skillId)}`),
  });
}

export function useCatalogRevisionQuery(revisionId: string | null) {
  return useQuery({
    queryKey: catalogRevisionKey(revisionId),
    enabled: revisionId !== null,
    staleTime: Infinity,
    queryFn: () =>
      apiGet<CatalogRevisionDetail>(
        `${CATALOG_API}/revisions/${encodeURIComponent(revisionId ?? "")}`,
      ),
  });
}

function useCatalogMutation<TRequest, TResult>(
  toCall: (request: TRequest) => { path: string; body: unknown },
) {
  const queryClient = useQueryClient();
  const refresh = () =>
    Promise.all(MUTABLE_KEYS.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
  return useMutation({
    mutationFn: async (request: TRequest) => {
      const { path, body } = toCall(request);
      const response = await apiSend<TResult>("POST", `${CATALOG_API}${path}`, body);
      if (response === undefined) {
        throw new Error("the catalog returned no response");
      }
      return response;
    },
    onSuccess: refresh,
    // A refusal, e.g. because the catalog is suspended, means the page is out of date too.
    onError: () => void refresh(),
  });
}

export function useImportToCatalog() {
  return useCatalogMutation<CatalogImportRequest, CatalogImportResult>((request) => ({
    path: "/import",
    body: request,
  }));
}

/** Checks every managed installation when `installationIds` is omitted. */
export function useVerifyInstallations() {
  return useCatalogMutation<{ installationIds?: string[] }, CatalogVerifyResult>((request) => ({
    path: "/installations/verify",
    body: request,
  }));
}

/** Drops the record of one managed installation; its files stay on disk. */
export function useForgetInstallation() {
  return useCatalogMutation<
    { installationId: string; confirm: true },
    CatalogForgetInstallationResult
  >(({ installationId, confirm }) => ({
    path: `/installations/${encodeURIComponent(installationId)}/forget`,
    body: { confirm },
  }));
}

/** Imports what is on disk as a new revision and makes it the baseline of the installation. */
export function useAcceptCurrentContent() {
  return useCatalogMutation<
    { installationId: string } & CatalogAcceptCurrentRequest,
    CatalogAcceptCurrentResult
  >(({ installationId, ...body }) => ({
    path: `/installations/${encodeURIComponent(installationId)}/accept-current`,
    body,
  }));
}

export function useRetireCatalogSkill() {
  return useCatalogMutation<{ skillId: string; confirm: true }, CatalogSkillDto>(
    ({ skillId, confirm }) => ({
      path: `/skills/${encodeURIComponent(skillId)}/retire`,
      body: { confirm },
    }),
  );
}

export function useRunCatalogFsck() {
  return useCatalogMutation<void, CatalogFsckReportDto>(() => ({ path: "/fsck", body: {} }));
}
