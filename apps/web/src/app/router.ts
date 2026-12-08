// Hash routes, so the site works on any static host and every screen has a
// link. An invite link's `#join=...` fragment is its own route; the secret
// in it never leaves the browser, because browsers don't send fragments.

import { useEffect, useState } from "react";
import { isJoinHash, NEW_PROJECT_HASH, NEW_PROJECT_PATH } from "../shared/routes";
import { takeJoinLinkFromAddress } from "./joinLink";

/** A project screen's tab. */
export const PROJECT_TABS = ["brief", "work", "decisions", "time", "agent", "settings"] as const;

/** One of PROJECT_TABS. */
export type ProjectTab = (typeof PROJECT_TABS)[number];

/** Every screen. */
export type Route =
  | { name: "home"; create?: boolean }
  | { name: "project"; project: string; tab: ProjectTab }
  | { name: "decision"; project: string; id: string }
  | { name: "join" }
  | { name: "missing" };

/** Reads a route from a location hash. */
export function parseRoute(hash: string): Route {
  if (isJoinHash(hash)) {
    return { name: "join" };
  }
  const path = hash.replace(/^#\/?/, "");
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
  const [first, project, second, third] = parts;
  if (first !== "p" || project === undefined || project === "") {
    return { name: "missing" };
  }
  if (second === undefined || second === "") {
    return { name: "project", project, tab: "brief" };
  }
  if (second === "d" && third !== undefined && third !== "") {
    return { name: "decision", project, id: third };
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
};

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
