import { useEffect, useState } from "react";

/**
 * Dependency-free hash router. The plan's stack (§12.1) deliberately lists no
 * router library; hash URLs keep deep links and browser back/forward working
 * for a localhost SPA without any server-side route handling.
 *
 * Shape: #/segment/param?key=value
 */
export interface Route {
  /** First hash segment, e.g. "skills" for #/skills/abc. Empty = dashboard. */
  page: string;
  /** Remaining segments, URL-decoded. */
  params: string[];
  /** Query part of the hash, e.g. #/instances?platform=x. */
  query: URLSearchParams;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // A hand-edited malformed hash should lead to a harmless unknown route,
    // not crash the whole local app.
    return segment;
  }
}

export function parseHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const segments = pathPart
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(decodeSegment);
  return {
    page: segments[0] ?? "",
    params: segments.slice(1),
    query: new URLSearchParams(queryPart),
  };
}

export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

/** Builds a #/... href from segments and optional query entries. */
export function hrefTo(segments: string[], query?: Record<string, string>): string {
  const path = segments.map((segment) => encodeURIComponent(segment)).join("/");
  const search = new URLSearchParams(
    Object.entries(query ?? {}).filter(([, value]) => value !== ""),
  ).toString();
  return `#/${path}${search === "" ? "" : `?${search}`}`;
}

export function navigateTo(segments: string[], query?: Record<string, string>): void {
  window.location.hash = hrefTo(segments, query);
}
