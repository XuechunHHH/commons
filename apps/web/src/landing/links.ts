// Which landing-page links open a new tab (owner decision): only external
// ones, absolute http(s) links to another origin, such as the source on
// GitHub. Links into the site and the app stay in this tab.

/** What an external link opens in. */
export const NEW_TAB = { target: "_blank", rel: "noopener noreferrer" } as const;

/** True when `href` is an absolute http(s) link to another origin. */
export function isExternal(href: string): boolean {
  if (!/^https?:\/\//i.test(href)) {
    return false;
  }
  const here = globalThis.location?.origin;
  return here === undefined || new URL(href).origin !== here;
}

/** The target and rel for a link: a new tab for an external link, nothing for an internal one. */
export function linkTarget(href: string): typeof NEW_TAB | Record<string, never> {
  return isExternal(href) ? NEW_TAB : {};
}
