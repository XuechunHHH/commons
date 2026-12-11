// Hash routes, so the site works on any static host and every screen has a
// link. An invite link's `#join=...` fragment is its own route; the secret
// in it never leaves the browser, because browsers don't send fragments.

import { useEffect, useState } from "react";
import { isJoinHash, NEW_PROJECT_HASH, NEW_PROJECT_PATH } from "../shared/routes";
import { takeJoinLinkFromAddress } from "./joinLink";

/** A project screen's tab. */
export const PROJECT_TABS = [
  "brief",
  "work",
  "board",
  "updates",
  "decisions",
  "time",
  "agent",
  "settings",
] as const;

/** One of PROJECT_TABS. */
export type ProjectTab = (typeof PROJECT_TABS)[number];

/** The path of a flagged decision's view under the decision's own path. */
export const CHECK_PATH = "check";

/** The path of the milestones screen under a project, next to the board. */
export const MILESTONES_PATH = "milestones";

/** Every screen. */
export type Route =
  | { name: "home"; create?: boolean }
  | { name: "project"; project: string; tab: ProjectTab }
  | { name: "decision"; project: string; id: string }
  /** A flagged decision: what it used against the source now (LLD-14). */
  | { name: "check"; project: string; id: string }
  | { name: "milestones"; project: string }
  | { name: "join" }
  | { name: "missing" };

/** Reads a route from a location hash. */
export function parseRoute(hash: string): Route {
  if (isJoinHash(hash)) {
    return { name: "join" };
  }
  // A query, such as the board's filters, is the screen's own (`boardQuery`).
  const path = hash.replace(/^#\/?/, "").replace(/\?.*$/, "");
  if (path === "") {
    return { name: "home" };
  }
  if (path === NEW_PROJECT_PATH && hash.startsWith("#/")) {
    return { name: "home", create: true };
  }
  const parts = path.split("/").map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return "";
    }
  });
  const [first, project, second, third, fourth] = parts;
  if (first !== "p" || project === undefined || project === "") {
    return { name: "missing" };
  }
  if (second === undefined || second === "") {
    return { name: "project", project, tab: "brief" };
  }
  if (second === "d" && third !== undefined && third !== "") {
    if (fourth === CHECK_PATH && parts.length === 5) {
      return { name: "check", project, id: third };
    }
    return fourth === undefined ? { name: "decision", project, id: third } : { name: "missing" };
  }
  if (second === MILESTONES_PATH && third === undefined) {
    return { name: "milestones", project };
  }
  if ((PROJECT_TABS as readonly string[]).includes(second) && third === undefined) {
    return { name: "project", project, tab: second as ProjectTab };
  }
  return { name: "missing" };
}

/** The link to a route. */
export function href(route: Route): string {
  switch (route.name) {
    case "home":
      return route.create === true ? NEW_PROJECT_HASH : "#/";
    case "project":
      return route.tab === "brief"
        ? `#/p/${encodeURIComponent(route.project)}`
        : `#/p/${encodeURIComponent(route.project)}/${route.tab}`;
    case "decision":
      return `#/p/${encodeURIComponent(route.project)}/d/${encodeURIComponent(route.id)}`;
    case "check":
      return `#/p/${encodeURIComponent(route.project)}/d/${encodeURIComponent(route.id)}/${CHECK_PATH}`;
    case "milestones":
      return `#/p/${encodeURIComponent(route.project)}/${MILESTONES_PATH}`;
    case "join":
    case "missing":
      return "#/";
  }
}

/** Shortcuts for the common links. */
export const links = {
  home: () => href({ name: "home" }),
  tab: (project: string, tab: ProjectTab) => href({ name: "project", project, tab }),
  decision: (project: string, id: string) => href({ name: "decision", project, id }),
  check: (project: string, id: string) => href({ name: "check", project, id }),
  milestones: (project: string) => href({ name: "milestones", project }),
  board: (project: string, query: Partial<BoardQuery> = {}) => boardHref(project, query),
};

/** The board's filters and open item, kept in the address after a `?`. */
export type BoardQuery = {
  /** "commons", "github", or "notion". */
  source: string | null;
  /** A milestone, work item, or database, by ID. */
  in: string | null;
  assignee: string | null;
  label: string | null;
  /** The item whose panel is open. */
  item: string | null;
};

/** The names of BoardQuery's keys, in the order the address lists them. */
export const BOARD_QUERY_KEYS = ["source", "in", "assignee", "label", "item"] as const;

/** The board's query in a location hash. Unknown keys and empty values are ignored. */
export function boardQuery(hash: string): BoardQuery {
  const at = hash.indexOf("?");
  const params = new URLSearchParams(at === -1 ? "" : hash.slice(at + 1));
  const query: BoardQuery = { source: null, in: null, assignee: null, label: null, item: null };
  for (const key of BOARD_QUERY_KEYS) {
    const value = params.get(key);
    query[key] = value === null || value === "" ? null : value;
  }
  return query;
}

/** The link to the board with `query`. */
export function boardHref(project: string, query: Partial<BoardQuery>): string {
  const params = new URLSearchParams();
  for (const key of BOARD_QUERY_KEYS) {
    const value = query[key];
    if (value !== null && value !== undefined && value !== "") {
      params.set(key, value);
    }
  }
  const search = params.toString();
  return `${href({ name: "project", project, tab: "board" })}${search === "" ? "" : `?${search}`}`;
}

/** The current route, updated on every hash change. */
export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  useEffect(() => {
    const onChange = () => {
      // An invite link opened in a tab that already runs Commons is only a
      // hash change: take its secret out of the address bar here too.
      takeJoinLinkFromAddress(window.location, window.history);
      setRoute(parseRoute(window.location.hash));
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

/** Goes to a route. */
export function navigate(route: Route): void {
  window.location.hash = href(route);
}

/**
 * Goes to a route in place of the current history entry. A fragment-only
 * `location.replace` still fires `hashchange`, so `useRoute` sees it.
 */
export function replaceRoute(route: Route): void {
  window.location.replace(href(route));
}

/** The location hash, updated on every hash change, for a screen that reads its own query. */
export function useLocationHash(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash;
}
