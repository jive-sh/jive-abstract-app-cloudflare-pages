# jive-abstract-app-cloudflare-pages

A [Jive](https://github.com/jive-sh/jive) abstract for static sites served by [Cloudflare Pages](https://pages.cloudflare.com).
A site whose `package.json` extends it gets a full plan-driven CI/CD pipeline with no pipeline code of its own:

- Every pull request builds and audits the site and deploys a **production-isolated `Preview` deployment** to its own
  `https://pr-<id>.<project>.pages.dev/` origin served at `/` — never mutating production, never reading production's
  head, never touching custom domains or DNS, and requiring only the `preview` permission on `static-site-host.site`.
- Every push (or manual run) on `main` publishes the site to **`Production`** (served at `https://<domain>/` when a
  custom domain is configured, or `https://<project>.pages.dev/` otherwise) through its Jive organization's
  `static-site-host.site` resource (`jive org <owner> on static-site-host.site`), waits until Cloudflare Pages serves
  it, and — when a custom `domain` is configured — idempotently attaches the custom domain on Cloudflare Pages and
  reconciles its DNS `CNAME` record set (`<zone>/<relativeName>/cname -> <project>.pages.dev`) via
  `domain-host.record-set` (failing CI hard if either cannot complete).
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
    "jive-abstract-app-cloudflare-pages": "^0.2.0",
  },
  "jive": {
    "app-cloudflare-pages": {
      "domain": "docs.acme.com",
      "previews": true,
    },
  },
}
```

The build convention is built in: `package.json` defines a `build` script that writes the built static site into `dist/`
(with `dist/index.html` at the site root).

| Field      | Meaning                                                                                                                                                                                              |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain`   | Bare lowercase production hostname (`docs.acme.com`, never `https://…`), or `null` for `https://<project>.pages.dev/`. Production deploys attach it on Cloudflare Pages and reconcile its DNS CNAME. |
| `previews` | When `true`, `PULL_REQUEST` runs deploy an isolated `Preview` environment at `https://pr-<id>.<project>.pages.dev/` without touching production, custom domains, or DNS.                             |

Every field is required and both `package.schema.json` (`propertyNames`) and the manifest validator reject unknown keys.
Both `bun run jive:cicd:build` and `jive-app-cloudflare-pages dev` keep `package.schema.json` current.

## What each hook does

| Hook               | Behavior                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build:plan`       | Validates `package.json` and prints the plan-mode `BuildPlan` JSON (`tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }]`, `ordering: "parallel"`). |
| `build`            | Writes Draft-07 `package.schema.json` (and sets `"$schema": "./package.schema.json"`), validates `package.json` (strict schema + cross-field rules), runs `bun run build`, and verifies `dist/index.html`. No `CNAME` or `.nojekyll` files are needed on Cloudflare Pages. |
| `audit`            | Validates `package.json` (strict schema + cross-field rules), verifies exact `"$schema": "./package.schema.json"` and `package.schema.json` freshness, runs `jive-abstract-library`'s affected-graph audit (typecheck, affected tests, lint, format, `renovate.json`; pass `--all` or set `JIVE_AUDIT_FULL=1` for a full run), and runs the `cloudflare-pages-site` audit phase verifying `dist/index.html` and clean regular files (no symlinks or `.git`). |
| `deploy:plan`      | In unified plan mode (`JIVE_DEPLOY_ENVIRONMENT` unset): on `PULL_REQUEST` with `previews: true`, plans `Preview` at `https://pr-<id>.<project>.pages.dev/` with `requiredSecrets: []`; on `main` `COMMIT`/`DIRECT_WORKFLOW_RUN`, plans `Production` at `https://<domain>/` (or `https://<project>.pages.dev/`) with `requiredSecrets: []`; otherwise prints `{"tasks":[],"ordering":"sequential"}`. Supports legacy `JIVE_DEPLOY_ENVIRONMENT` fallback for both `Preview` and `Production`. |
| `upload-artifacts` | No-op; the shared pipeline's artifact already carries `dist/`.                                                                                                                                                                                                                   |
| `deploy`           | Requires GitHub Actions OIDC (`ACTIONS_ID_TOKEN_REQUEST_URL` + `ACTIONS_ID_TOKEN_REQUEST_TOKEN`), verifies `dist/` and `siteFileLimits`, and calls `jive org <owner> on static-site-host.site`: for `Preview`, calls `stage-preview-files`, `publish-preview` (targeting `pr-<id>`, never `main`), and `preview-publication` (requiring only `preview` permission, never calling `published-files`, `publish`, `update`, or `domain-host`); for `Production`, refuses `PULL_REQUEST` events, reads `published-files`, stages only missing blobs with `stage-files`, calls `publish` with `expectedHeadSha`, polls `publication` until served, and — when `domain` is set — idempotently attaches the custom domain on Cloudflare Pages (`static-site-host.site get`/`update`) and reconciles the DNS `CNAME` record set (`<zone>/<relativeName>/cname -> <project>.pages.dev`, using `@` for apex domains) by walking domain suffixes via `domain-host.zone get` + strictly hostname+type-scoped `domain-host.record-set get`/`create`/`update`, failing non-zero if any step is refused or conflicts. |

## Preview isolation guarantees

Cloudflare Pages provides native per-PR preview deployments meeting both isolation requirements:

- **Production isolation:** `Preview` deploys only call `stage-preview-files`, `publish-preview` (targeting `pr-<id>`,
  never `main`), and `preview-publication` — requiring only the `preview` permission, never `publish`, `administer`, or
  `domain-host`. Production deploys refuse `PULL_REQUEST` events even if invoked directly with
  `JIVE_DEPLOY_ENVIRONMENT=Production`.
- **Origin & path isolation:** Each pull request serves at the root (`/`) of its own `https://pr-<id>.<project>.pages.dev/`
  origin, preserving root-relative links and assets without sharing production's Same-Origin Policy scope.

## Developing

```sh
bun install
bun run jive:cicd:build   # builds library, compiles src/template into dist/base/template, updates package.schema.json
bun run jive:cicd:audit   # manifest + schema check, typecheck, unit & hook tests, lint, format
```
