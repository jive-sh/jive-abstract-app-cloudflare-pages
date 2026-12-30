import { Array as Arr, Option, Schema, SchemaTransformation } from "effect";
import { CicdSchema, makeJivePackageJsonSchema, type CicdConfig } from "jive-abstract-library";

/**
 * The shape a package.json must have to be built and deployed by this abstract. The dev server and build hook turn
 * `PackageJsonSchema` into the JSON Schema written beside the package's own package.json, and every hook decodes
 * against it, then checks `crossFieldErrors`.
 */

/** The abstract's own block under `jive`, named after its kind as every abstract's block is. */
export const ABSTRACT_KEY = "app-cloudflare-pages";

/** Hook scripts, which the build script cannot be: the build hook runs it, so naming one would loop. */
const HOOK_SCRIPT_PREFIX = "jive:cicd:";

/**
 * A bare lowercase hostname of two or more DNS labels, such as "docs.jive.sh": no scheme, port or path. Custom domains
 * are bound on the Cloudflare Pages project through the organization's `sites.setup` rather than a `CNAME` file.
 */
const Hostname = Schema.NonEmptyString.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
);

/** Why a folder cannot be the site; none when it can. */
function outputDirProblem(path: string): Option.Option<string> {
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return Option.some(`"${path}" must be relative to the package`);
  const segments = path.split(/[\\/]/).filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) return Option.some(`"${path}" is the package itself, which would publish its source and node_modules`);
  if (segments.includes("..")) return Option.some(`"${path}" must stay inside the package`);
  return Option.none();
}

/**
 * `Schema.OptionFromNullOr`, spelled out so the description sits on the nullable shape the JSON Schema is generated
 * from; one on the Option it decodes to never reaches the editor.
 */
const Domain = Schema.NullOr(Hostname)
  .annotate({
    description:
      "The site's custom production domain, e.g. \"docs.jive.sh\", or null to serve production at https://<project>.pages.dev/. The custom domain is bound on Cloudflare Pages through the organization's static-site-host setup; previews always deploy to isolated https://<preview>.<project>.pages.dev/ origins.",
  })
  .pipe(Schema.decodeTo(Schema.Option(Schema.toType(Hostname)), SchemaTransformation.optionFromNullOr()));

/** The `app-cloudflare-pages` block. Every field is required, so the schema lists everything a package can configure. */
export const AppCloudflarePagesSchema = Schema.Struct({
  buildScript: Schema.NonEmptyString.annotate({
    description: 'The package.json script that writes the site into outputDir, e.g. "build". The build hook runs it as `bun run <buildScript>`.',
  }),
  outputDir: Schema.NonEmptyString.annotate({
    description: 'The folder, relative to the package, that buildScript writes the site into, e.g. "dist". Its contents are what Cloudflare Pages serves.',
  }).check(Schema.makeFilter((path) => Option.getOrElse(outputDirProblem(path), () => true))),
  domain: Domain,
  previews: Schema.Boolean.annotate({
    description:
      'If true, pull requests deploy an isolated "Preview" environment to https://<preview>.<project>.pages.dev/ through static-site-host.site without touching production.',
  }),
});
export type AppCloudflarePagesConfig = Schema.Schema.Type<typeof AppCloudflarePagesSchema>;

/** The `jive` block, as transitional `jive:cicd:get-config` prints it. */
export const JivePackageConfig = Schema.Struct({
  cicd: CicdSchema,
  "app-cloudflare-pages": AppCloudflarePagesSchema,
});
export type JivePackageConfig = Schema.Schema.Type<typeof JivePackageConfig>;

export const PackageJsonSchema = makeJivePackageJsonSchema({
  "app-cloudflare-pages": AppCloudflarePagesSchema,
});
export type PackageJson = Schema.Schema.Type<typeof PackageJsonSchema>;

/** The production environment a package deploys its site to, and the branch that deploys it. */
export interface DeployTarget {
  readonly branch: string;
  readonly environment: string;
}

function deployTargets(cicd: CicdConfig): ReadonlyArray<DeployTarget> {
  return Object.entries(cicd.deploy.branches).flatMap(([branch, environments]) => environments.map((environment) => ({ branch, environment })));
}

/** Default plan-mode Cloudflare Pages deployment settings when a migrated package omits the legacy `jive.cicd` block. */
export const DEFAULT_DEPLOY_BRANCH = "main";
export const DEFAULT_DEPLOY_ENVIRONMENT = "Production";
export const PREVIEW_DEPLOY_ENVIRONMENT = "Preview";
export const DEFAULT_DEPLOY_VERB = "Deploy to";
export const DEFAULT_RUNNER = "ubuntu-latest";

/**
 * Where the site deploys to production, once `crossFieldErrors` has passed, which leaves at most one production branch
 * and environment. None when `cicd.deploy.branches` is `{}`.
 */
export function siteDeployTarget(cicd: CicdConfig): Option.Option<DeployTarget> {
  return Arr.head(deployTargets(cicd));
}

/**
 * Resolves the site's production deploy target: honors legacy `jive.cicd.deploy.branches` when present (including `{}`
 * for no production deploy), and defaults to `Production` on `main` for migrated plan-mode packages without `jive.cicd`.
 */
export function resolvedSiteDeployTarget(maybeCicd: Option.Option<CicdConfig>): Option.Option<DeployTarget> {
  return Option.match(maybeCicd, {
    onNone: () => Option.some({ branch: DEFAULT_DEPLOY_BRANCH, environment: DEFAULT_DEPLOY_ENVIRONMENT }),
    onSome: (cicd) => siteDeployTarget(cicd),
  });
}

/** Whether isolated PR previews are enabled for this package. */
export function previewsEnabled(input: { readonly config: AppCloudflarePagesConfig; readonly maybeCicd: Option.Option<CicdConfig> }): boolean {
  return Option.match(input.maybeCicd, {
    onNone: () => input.config.previews,
    onSome: (cicd) => input.config.previews && cicd.deploy.previews,
  });
}

/**
 * Rules that span `cicd`, `scripts` and `app-cloudflare-pages`, which no field-level check can see. Returned as one
 * message per broken rule, so a manifest that breaks several is fixed in one pass.
 */
export function crossFieldErrors(packageJson: Pick<PackageJson, "scripts" | "jive">): ReadonlyArray<string> {
  const { cicd: maybeCicd } = packageJson.jive;
  const siteConfig = packageJson.jive[ABSTRACT_KEY];
  const { buildScript } = siteConfig;
  const errors: Array<string> = [];

  if (Option.isSome(maybeCicd)) {
    const cicd = maybeCicd.value;
    const targets = deployTargets(cicd);
    if (targets.length > 1) {
      errors.push(
        `cicd.deploy.branches must deploy at most one production environment from one branch, since a Cloudflare Pages project has one production branch; it deploys ${targets.map(({ branch, environment }) => `"${environment}" from "${branch}"`).join(", ")}`,
      );
    }
    if (cicd.deploy.previews !== siteConfig.previews) {
      errors.push(
        `cicd.deploy.previews (${String(cicd.deploy.previews)}) disagrees with jive.${ABSTRACT_KEY}.previews (${String(siteConfig.previews)}); keep both equal or migrate off legacy jive.cicd`,
      );
    }
  }
  if (buildScript.startsWith(HOOK_SCRIPT_PREFIX)) {
    errors.push(
      `jive.${ABSTRACT_KEY}.buildScript is "${buildScript}", a hook script; the build hook runs buildScript, so it must name the script that builds the site`,
    );
  } else if (!Object.hasOwn(packageJson.scripts, buildScript)) {
    errors.push(`jive.${ABSTRACT_KEY}.buildScript is "${buildScript}", which is not a script in package.json`);
  }
  return errors;
}
