// Settings shared by every vitest project.

// The package.json export condition that points at TypeScript source, so tests
// run against src without a build. tsconfig.base.json sets the same condition.
export const SOURCE_CONDITION = "@commons/source";

export const sourceResolve = {
  conditions: [SOURCE_CONDITION, "module", "node", "development|production"],
};
