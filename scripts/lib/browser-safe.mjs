// Rules for browser-safe packages. A package or app is browser-safe when its
// tsconfig.json sets `compilerOptions.types` to a list without "node", so its
// build has no Node.js types. Biome must then fail on a Node.js import in it:
// biome.json needs an override that includes `<dir>/**` and sets
// `correctness.noNodejsModules` to "error". The override may exclude tests and
// config files with `!` globs.

export const NODE_TYPES = "node";
export const BIOME_RULE = "noNodejsModules";

/**
 * @typedef {object} ProjectConfig
 * @property {string} dir The folder, relative to the repo root, such as `packages/core`.
 * @property {unknown} tsconfig Its parsed tsconfig.json.
 */

/**
 * @param {unknown} tsconfig A parsed tsconfig.json.
 * @returns {boolean}
 */
export function isBrowserSafe(tsconfig) {
  const types = /** @type {{ compilerOptions?: { types?: unknown } } | null} */ (tsconfig)
    ?.compilerOptions?.types;
  return Array.isArray(types) && !types.includes(NODE_TYPES);
}

/**
 * @param {unknown} setting A biome rule setting: a level, or an object with `level`.
 * @returns {boolean}
 */
function isError(setting) {
  if (setting === "error") {
    return true;
  }
  return typeof setting === "object" && setting !== null && "level" in setting
    ? setting.level === "error"
    : false;
}

/**
 * The folders that a biome.json override covering the Node.js import rule includes.
 * @param {unknown} biomeConfig A parsed biome.json.
 * @returns {Set<string>}
 */
export function guardedGlobs(biomeConfig) {
  /** @type {{ overrides?: { includes?: string[], linter?: { rules?: { correctness?: Record<string, unknown> } } }[] }} */
  const config = /** @type {any} */ (biomeConfig) ?? {};
  const globs = new Set();
  for (const override of config.overrides ?? []) {
    if (isError(override.linter?.rules?.correctness?.[BIOME_RULE])) {
      for (const glob of override.includes ?? []) {
        globs.add(glob);
      }
    }
  }
  return globs;
}

/**
 * Lists each browser-safe package that biome does not guard.
 * @param {ProjectConfig[]} projects
 * @param {unknown} biomeConfig
 * @returns {string[]}
 */
export function findUnguardedPackages(projects, biomeConfig) {
  const globs = guardedGlobs(biomeConfig);
  return projects
    .filter(({ dir, tsconfig }) => isBrowserSafe(tsconfig) && !globs.has(`${dir}/**`))
    .map(
      ({ dir }) =>
        `${dir} has no Node types, but no biome.json override includes "${dir}/**" with ${BIOME_RULE} set to "error"`,
    );
}
