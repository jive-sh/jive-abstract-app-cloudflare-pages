# jive-abstract-app-cloudflare-pages

A [Jive](https://github.com/jive-sh/jive) abstract for static sites served by [Cloudflare Pages](https://pages.cloudflare.com).
A site whose `package.json` extends it gets a full plan-driven CI/CD pipeline with no pipeline code of its own:

- Every pull request builds and audits the site and deploys a **production-isolated `Preview` deployment** to its own
  `https://pr-<id>.<project>.pages.dev/` origin served at `/` — never mutating production, never reading production's
  head, and requiring only the `preview` permission on `static-site-host.site`.
- Every push (or manual run) on `main` publishes the site to **`Production`** (served at `https://<domain>/` when a
  custom domain is configured, or `https://<project>.pages.dev/` otherwise) through its Jive organization's
  `static-site-host.site` resource (`jive org <owner> on static-site-host.site`), waiting until Cloudflare Pages serves
  it.
- The repository holds no Cloudflare API token or secret; deploy jobs authenticate with GitHub OIDC (`id-token: write`)
  and the organization's `jive-connector-cloudflare` keeps the Cloudflare sign-in sealed.

Its CLI is `jive-app-cloudflare-pages`. New sites can be created via `jive create app cloudflare pages` (rendered from
`src/template/` via `jive-abstract-abstraction`) or `jive-app-cloudflare-pages create <directory>`.

## Extending it

```jsonc
{
  "$schema": "./package.schema.json",
  "name": "@acme/docs",
  "version": "0.1.0",
  "license": "MIT",
  "type": "module",
  "scripts": {
    "jive:cicd:build:plan": "jive-app-cloudflare-pages cicd build-plan",
    "jive:cicd:build": "jive-app-cloudflare-pages cicd build",
    "jive:cicd:audit": "jive-app-cloudflare-pages cicd audit",
    "jive:cicd:deploy:plan": "jive-app-cloudflare-pages cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-app-cloudflare-pages cicd upload-artifacts",
    "jive:cicd:deploy": "jive-app-cloudflare-pages cicd deploy",
    "build": "astro build",
    "dev": "jive-app-cloudflare-pages dev",
  },
  "devDependencies": {
    "@types/bun": "^1.3.14",
    "jive-abstract-app-cloudflare-pages": "^0.1.0",
  },
  "jive": {
    "app-cloudflare-pages": {
      "buildScript": "build",
      "outputDir": "dist",
      "domain": "docs.acme.com",
      "previews": true,
    },
  },
}
```

| Field         | Meaning                                                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildScript` | The `package.json` script that writes the site into `outputDir`; the build hook runs `bun run <buildScript>`. Must not name a `jive:cicd:*` hook.    |
| `outputDir`   | The folder, relative to the package, holding the built site. Never the package itself, never outside it.                                             |
| `domain`      | Bare lowercase production hostname (`docs.acme.com`, never `https://…`), or `null` for `https://<project>.pages.dev/`. Bound via `sites.setup`.       |
| `previews`    | When `true`, `PULL_REQUEST` runs deploy an isolated `Preview` environment at `https://pr-<id>.<project>.pages.dev/` without touching production.     |

Every field is required so `package.schema.json` documents the entire contract. Both `bun run jive:cicd:build` and
`jive-app-cloudflare-pages dev` keep `package.schema.json` current.

## What each hook does

| Hook               | Behavior                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build:plan`       | Validates `package.json` and prints the plan-mode `BuildPlan` JSON (`tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }]`, `ordering: "parallel"`). |
| `build`            | Writes Draft-07 `package.schema.json` (and sets `"$schema": "./package.schema.json"`), validates `package.json` (schema + cross-field rules), runs `bun run <buildScript>`, and verifies `<outputDir>/index.html`. No `CNAME` or `.nojekyll` files are needed on Cloudflare Pages. |
| `audit`            | Validates `package.json` (schema + cross-field rules), verifies exact `"$schema": "./package.schema.json"` and `package.schema.json` freshness, runs `jive-abstract-library`'s affected-graph audit (typecheck, affected tests, lint, format, `renovate.json`; pass `--all` or set `JIVE_AUDIT_FULL=1` for a full run), and runs the `cloudflare-pages-site` audit phase verifying `<outputDir>/index.html` and clean regular files (no symlinks or `.git`). |
| `deploy:plan`      | In unified plan mode (`JIVE_DEPLOY_ENVIRONMENT` unset): on `PULL_REQUEST` with `previews: true`, plans `Preview` at `https://pr-<id>.<project>.pages.dev/` with `requiredSecrets: []`; on `main` `COMMIT`/`DIRECT_WORKFLOW_RUN`, plans `Production` at `https://<domain>/` (or `https://<project>.pages.dev/`) with `requiredSecrets: []`; otherwise prints `{"tasks":[],"ordering":"sequential"}`. Supports legacy `JIVE_DEPLOY_ENVIRONMENT` fallback for both `Preview` and `Production`. |
| `upload-artifacts` | No-op; the shared pipeline's artifact already carries `outputDir`.                                                                                                                                                                                                              |
| `deploy`           | Requires GitHub Actions OIDC (`ACTIONS_ID_TOKEN_REQUEST_URL` + `ACTIONS_ID_TOKEN_REQUEST_TOKEN`), verifies `outputDir` and `siteFileLimits`, and calls `jive org <owner> on static-site-host.site`: for `Preview`, calls `stagePreviewFiles`, `publishPreview` (targeting `pr-<id>`, never `main`), and `previewPublication` (requiring only `preview` permission, never calling `publishedFiles` or `publish`); for `Production`, refuses `PULL_REQUEST` events, reads `publishedFiles`, stages only missing blobs with `stageFiles`, calls `publish` with `expectedHeadSha`, and polls `publication` until served. |

## Preview isolation guarantees

Cloudflare Pages provides native per-PR preview deployments meeting both isolation requirements:

- **Production isolation:** `Preview` deploys only call `stagePreviewFiles`, `publishPreview` (targeting `pr-<id>`,
  never `main`), and `previewPublication` — requiring only the `preview` permission, never `publish`. Production
  deploys refuse `PULL_REQUEST` events even if invoked directly with `JIVE_DEPLOY_ENVIRONMENT=Production`.
- **Origin & path isolation:** Each pull request serves at the root (`/`) of its own `https://pr-<id>.<project>.pages.dev/`
  origin, preserving root-relative links and assets without sharing production's Same-Origin Policy scope.

## Developing

```sh
bun install
bun run jive:cicd:build   # builds library, compiles src/template into dist/base/template, updates package.schema.json
bun run jive:cicd:audit   # manifest + schema check, typecheck, unit & hook tests, lint, format
```
