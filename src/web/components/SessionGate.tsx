import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { SessionStatusResponse } from "../../shared/contracts/session.js";
import { setCsrfToken, setOnUnauthorized } from "../api/session-store.js";

/** Matches the fragment the CLI opens: #bootstrap=<token> (Phase 6 §3.1). */
const BOOTSTRAP_HASH = /^#bootstrap=([A-Za-z0-9_-]+)$/;

type GateState =
  | { phase: "checking" }
  | { phase: "ready" }
  | { phase: "unauthenticated"; reason: "no-session" | "bootstrap-rejected" | "expired" };

function takeBootstrapTokenFromUrl(): string | null {
  const match = BOOTSTRAP_HASH.exec(window.location.hash);
  if (match === null) {
    return null;
  }
  // Remove the token before anything else runs: replaceState rewrites the
  // current history entry, so the secret never survives in the URL bar,
  // browser history, or a copied link.
  window.history.replaceState(null, "", `${window.location.pathname}#/`);
  return match[1] ?? null;
}

async function exchangeBootstrap(token: string): Promise<string | null> {
  try {
    const response = await fetch("/api/v1/session/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as SessionStatusResponse;
    return body.csrfToken;
  } catch {
    return null;
  }
}

async function recoverSession(): Promise<string | null> {
  try {
    const response = await fetch("/api/v1/session");
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as SessionStatusResponse;
    return body.csrfToken;
  } catch {
    return null;
  }
}

/**
 * Blocks the app until the local session is established (Phase 6 §3.1):
 * exchange a #bootstrap= fragment token when present, otherwise recover an
 * existing HttpOnly-cookie session via GET /api/v1/session. Renders a
 * full-page explanation when neither works.
 */
export function SessionGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<GateState>({ phase: "checking" });

  const establish = useCallback(async () => {
    setState({ phase: "checking" });
    const token = takeBootstrapTokenFromUrl();
    if (token !== null) {
      const csrf = await exchangeBootstrap(token);
      if (csrf !== null) {
        setCsrfToken(csrf);
        setState({ phase: "ready" });
        return;
      }
      // A used/expired link may still sit next to a valid cookie session
      // (e.g. the user re-clicked the printed URL after authenticating).
      const recovered = await recoverSession();
      if (recovered !== null) {
        setCsrfToken(recovered);
        setState({ phase: "ready" });
        return;
      }
      setState({ phase: "unauthenticated", reason: "bootstrap-rejected" });
      return;
    }
    const csrf = await recoverSession();
    if (csrf !== null) {
      setCsrfToken(csrf);
      setState({ phase: "ready" });
      return;
    }
    setState({ phase: "unauthenticated", reason: "no-session" });
  }, []);

  // StrictMode runs effects twice; the exchange is single-use, so the second
  // invocation must not race the first with a doomed recovery attempt.
  const started = useRef(false);
  useEffect(() => {
    setOnUnauthorized(() => {
      setCsrfToken(null);
      setState({ phase: "unauthenticated", reason: "expired" });
    });
    if (!started.current) {
      started.current = true;
      void establish();
    }
    return () => setOnUnauthorized(null);
  }, [establish]);

  if (state.phase === "ready") {
    return children;
  }

  if (state.phase === "checking") {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-100 text-zinc-500">
        <p className="text-sm">Checking local session…</p>
      </div>
    );
  }

  const explanation =
    state.reason === "bootstrap-rejected"
      ? "This one-time link was already used or has expired."
      : state.reason === "expired"
        ? "Your local session ended (the server restarted or the session expired)."
        : "This browser has no session for the local agent-skill-hub server.";

  return (
    <div className="flex h-screen items-center justify-center bg-zinc-100 p-6 text-zinc-900">
      <div className="max-w-md rounded-lg border border-zinc-300 bg-white p-6 shadow-sm">
        <h1 className="text-base font-bold">Session required</h1>
        <p className="mt-2 text-[13px] text-zinc-600">{explanation}</p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-[13px] text-zinc-600">
          <li>
            Restart <code className="rounded bg-zinc-200 px-1">agent-skill-hub</code> in your
            terminal — it opens the UI with a fresh one-time link.
          </li>
          <li>
            Or run it with <code className="rounded bg-zinc-200 px-1">--no-open</code> and open the
            printed link manually.
          </li>
        </ul>
        <button
          type="button"
          onClick={() => void establish()}
          className="mt-4 rounded bg-zinc-900 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-zinc-700"
        >
          Check again
        </button>
      </div>
    </div>
  );
}
