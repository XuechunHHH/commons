# Releasing the CLI

The owner publishes `@commons-memory/cli` (in `apps/daemon`) to the public npm registry. Agents never run `npm login`, `npm adduser`, or `npm publish` without `--dry-run`.

The package bundles `@commons/core` into one file, `dist/cli.js`, through its `prepack` script. The repo's `.npmrc` sets `ignore-scripts=true`, which also skips `prepack`, so every pack and publish command below passes `--ignore-scripts=false`. That runs only this package's own scripts. It installs nothing, so no dependency's install script runs.

## First release only

1. Sign in at https://www.npmjs.com and create the organization `commons-memory` on the free plan, for public packages.
2. In a terminal, run `npm login --registry=https://registry.npmjs.org/`.

## Every release

1. Set the new `version` in `apps/daemon/package.json`, run `npm install --ignore-scripts` to update the lockfile, and merge that pull request.
2. Start from a clean, current `main` on Node.js 22.12 or later:

   ```sh
   git switch main && git pull --ff-only && git status --short   # prints nothing
   npm ci --registry=https://registry.npmjs.org/
   npm run check
   ```

3. Check the tarball. It lists `LICENSE`, `NOTICE`, `README.md`, `package.json`, `dist/cli.js`, and the four files under `adapters/`, and nothing else:

   ```sh
   npm pack --dry-run --ignore-scripts=false -w apps/daemon
   npm publish --dry-run --ignore-scripts=false -w apps/daemon
   ```

4. Publish:

   ```sh
   npm publish --ignore-scripts=false -w apps/daemon
   ```

5. Verify:

   ```sh
   npm view @commons-memory/cli
   npx --yes @commons-memory/cli@latest --version
   ```

   `npm view` shows the new version under `dist-tags.latest`, and the second command prints it.

After the first release, remove the "after the first publish" and "until the first publish" lines from `README.md`, `docs/guide.md`, and the landing page.
