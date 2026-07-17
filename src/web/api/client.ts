import { getCsrfToken, notifyUnauthorized } from "./session-store.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  let code = "unknown";
  let message = `request failed with status ${response.status}`;
  try {
    const body = (await response.json()) as { error?: string; message?: string };
    if (typeof body.error === "string") {
      code = body.error;
    }
    if (typeof body.message === "string") {
      message = body.message;
    }
  } catch {
    // Non-JSON error body; keep the generic message.
  }
  if (response.status === 401) {
    // The in-memory server session is gone (restart/expiry): flip the UI
    // into its session-expired state instead of surfacing raw errors.
    notifyUnauthorized();
  }
  return new ApiError(response.status, code, message);
}

/** All UI traffic is same-origin (/api/...); no external hosts, ever. */
export async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(path);
  if (!response.ok) {
    throw await toApiError(response);
  }
  return (await response.json()) as T;
}

export async function apiSend<T>(
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T | undefined> {
  // Phase 6 §3.2: every mutation carries the session CSRF token and a JSON
  // content type; bodyless mutations send {} so the content type is honest.
  const headers: Record<string, string> = { "content-type": "application/json" };
  const csrfToken = getCsrfToken();
  if (csrfToken !== null) {
    headers["x-agent-skill-hub-csrf"] = csrfToken;
  }
  const response = await fetch(path, {
    method,
    headers,
    body: JSON.stringify(body ?? {}),
  });
  if (!response.ok) {
    throw await toApiError(response);
  }
  if (response.status === 204) {
    return undefined;
  }
  return (await response.json()) as T;
}
