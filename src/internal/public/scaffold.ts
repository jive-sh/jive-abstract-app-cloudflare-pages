import { Formatter, Option, Schema } from "effect";
import { REQUIRED_SCRIPTS } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME, CLI_CMD_NAME } from "../common/constants";
import { PACKAGE_SCHEMA_FILE, renderPackageJsonSchema } from "../common/package-schema";
import { ABSTRACT_KEY, AppCloudflarePagesSchema, PackageJsonSchema } from "./manifest";

/** What a new package is scaffolded from. */
export interface ScaffoldInput {
  /** The new package's npm name, e.g. "@acme/docs". */
  readonly packageName: string;
  /** The custom domain to serve production at, e.g. "docs.example.com"; none for `https://<project>.pages.dev/`. */
  readonly domain: Option.Option<string>;
  /** Whether pull requests deploy isolated Preview environments on Cloudflare Pages. */
  readonly previews: boolean;
  /** The version of this abstract the package starts on, as a dev dependency. */
  readonly abstractVersion: string;
}

/** Files to write, by path relative to the package root. */
export type ScaffoldFiles = Readonly<Record<string, string>>;

function json(value: unknown): string {
  return `${Formatter.formatJson(value, { space: 2 })}\n`;
}

function lines(...text: ReadonlyArray<string>): string {
  return `${text.join("\n")}\n`;
}

/**
 * The site block as package.json holds it. A domain is written as it was given: every hook checks it and says what is
 * wrong with it, so the scaffold doesn't check it as well.
 */
const encodeSite = Schema.encodeSync(AppCloudflarePagesSchema, {
  disableChecks: true,
});

/** The hook each `jive:cicd:*` script runs: the script's name after the prefix, with `build:plan` and `deploy:plan` as `build-plan` and `deploy-plan`. */
function hookCommand(script: (typeof REQUIRED_SCRIPTS)[number]): string {
  return `${CLI_CMD_NAME} cicd ${script.slice("jive:cicd:".length).replace(":", "-")}`;
}

/**
 * Jive's standard caller. It grants only what the shared pipeline's jobs get, the checkout's `contents: read` and
 * `id-token: write`: the organization's server verifies the deploy job's ID token, and its Cloudflare connector deploys
 * both isolated PR previews and production releases.
 */
const PIPELINE_YML = lines(
  "name: CI/CD Pipeline",
  "",
  "concurrency:",
  "  group: ${{ github.workflow }}-${{ github.ref }}",
  "  cancel-in-progress: true",
  "",
  "on:",
  "  pull_request:",
  "  push:",
  "  workflow_dispatch:",
  "",
  "# The shared pipeline's jobs get an ID token and the checkout's read, nothing more. The organization's server verifies",
  "# the deploy job's ID token, and its Cloudflare connector publishes previews and production builds for it.",
  "permissions:",
  "  contents: read",
  "  id-token: write",
  "",
  "jobs:",
  "  pipeline:",
  "    name: Pipeline",
  "    uses: jive-sh/jive/.github/workflows/reusable-pipeline.yml@main",
  "    secrets: inherit",
);

const RENOVATE_JSON = json({
  $schema: "https://docs.renovatebot.com/renovate-schema.json",
  extends: ["github>jive-sh/.github"],
});

const GITIGNORE = lines("node_modules", "dist", ".DS_Store", "package.schema.json");

/**
 * The strict settings every Jive package type-checks with, plus the browser's types. It extends this package's own
 * tsconfig.json, which extends jive-abstract-library's: an isolated install lets a site reach only the packages it
 * depends on itself.
 */
const TSCONFIG = json({
  extends: `${ABSTRACT_PACKAGE_NAME}/tsconfig.json`,
  compilerOptions: { lib: ["ESNext", "DOM", "DOM.Iterable"] },
});

function indexHtml(input: ScaffoldInput): string {
  return lines(
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `    <title>${input.packageName}</title>`,
    "  </head>",
    "  <body>",
    `    <h1>${input.packageName}</h1>`,
    "  </body>",
    "</html>",
  );
}

function readme(input: ScaffoldInput): string {
  const served = Option.match(input.domain, {
    onNone: () => "at `https://<project>.pages.dev/`",
    onSome: (domain) => `at \`https://${domain}/\``,
  });
  return lines(
    `# ${input.packageName}`,
    "",
    `A static site served by Cloudflare Pages ${served}. It extends \`${ABSTRACT_PACKAGE_NAME}\`, whose`,
    `\`${CLI_CMD_NAME}\` CLI builds it and deploys isolated pull-request previews and \`main\` production releases`,
    "through the repository's Jive organization (`jive org <owner> on static-site-host.site`).",
    "",
    "- `src/index.html` is the site; `bun run build` bundles it into `dist/` with Bun's HTML bundler. Replace the",
    `  \`build\` script with any generator that writes the site into \`jive.${ABSTRACT_KEY}.outputDir\`.`,
    "- `bun run dev` keeps `package.schema.json` current, so your editor checks the `jive` block in `package.json`.",
    "- `bun run jive:cicd:audit` validates `package.json` and `package.schema.json`, type-checks, tests, lints and",
    "  format-checks the site's own code, then verifies the built site.",
    "- The deploy needs no secret: it deploys through the Cloudflare connector of the repository's Jive organization",
    "  (`jive org <owner> on static-site-host.site`), with isolated PR previews on `*.pages.dev` and production on `main`.",
  );
}

/** Every file a new Cloudflare Pages package starts with. */
export function scaffoldFiles(input: ScaffoldInput): ScaffoldFiles {
  return {
    "package.json": json({
      $schema: "./package.schema.json",
      name: input.packageName,
      version: "0.1.0",
      license: "MIT",
      type: "module",
      scripts: {
        ...Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, hookCommand(script)])),
        build: "bun build ./src/index.html --outdir dist",
        dev: `${CLI_CMD_NAME} dev`,
      },
      devDependencies: {
        "@types/bun": "^1.3.14",
        [ABSTRACT_PACKAGE_NAME]: `^${input.abstractVersion}`,
      },
      jive: {
        [ABSTRACT_KEY]: encodeSite({
          buildScript: "build",
          outputDir: "dist",
          domain: input.domain,
          previews: input.previews,
        }),
      },
    }),
    ".gitignore": GITIGNORE,
    [PACKAGE_SCHEMA_FILE]: renderPackageJsonSchema(PackageJsonSchema),
    "renovate.json": RENOVATE_JSON,
    ".github/workflows/pipeline.yml": PIPELINE_YML,
    "tsconfig.json": TSCONFIG,
    "src/index.html": indexHtml(input),
    "README.md": readme(input),
  };
}
