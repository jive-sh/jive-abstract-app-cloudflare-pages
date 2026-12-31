import { Array as Arr, Option, Schema, SchemaTransformation } from "effect";
import { CicdSchema, makeJivePackageJsonSchema, type CicdConfig } from "jive-abstract-library";

/**
 * The shape a package.json must have to be built and deployed by this abstract. The dev server and build hook turn
 * `PackageJsonSchema` into the JSON Schema written beside the package's own package.json, and every hook decodes
 * against it, then checks strict `jive` keys and `crossFieldErrors`.
 */

/** The abstract's own block under `jive`, named after its kind as every abstract's block is. */
export const ABSTRACT_KEY = "app-cloudflare-pages";

/** Standard package.json script that builds the site into `SITE_OUTPUT_DIR`. */
export const SITE_BUILD_SCRIPT = "build";

/** Standard folder, relative to the package root, holding the built site Cloudflare Pages serves. */
export const SITE_OUTPUT_DIR = "dist";

/**
 * A bare lowercase hostname of two or more DNS labels, such as "docs.jive.sh": no scheme, port or path. Production
 * deploys attach custom domains on Cloudflare Pages via `static-site-host.site` and reconcile DNS `CNAME` records via
 * `domain-host` rather than writing a `CNAME` file.
 */
const Hostname = Schema.NonEmptyString.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
);

/**
 * `Schema.OptionFromNullOr`, spelled out so the description sits on the nullable shape the JSON Schema is generated
 * from; one on the Option it decodes to never reaches the editor.
 */
const Domain = Schema.NullOr(Hostname)
  .annotate({
    description:
      'The site\'s custom production domain, e.g. "docs.jive.sh", or null to serve production at https://<project>.pages.dev/. Production deploys idempotently attach the custom domain on Cloudflare Pages (static-site-host.site) and reconcile its DNS CNAME record through domain-host; previews always deploy to isolated https://<preview>.<project>.pages.dev/ origins.',
  })
  .pipe(Schema.decodeTo(Schema.Option(Schema.toType(Hostname)), SchemaTransformation.optionFromNullOr()));

/** Constrains generated Draft-07 JSON Schema property names to `keys` so editors reject unknown keys immediately. */
const allowOnlyKeys = (keys: ReadonlyArray<string>) =>
  Schema.makeFilter(() => true, {
    toJsonSchema: () => ({ propertyNames: { enum: [...keys] } }),
  });

/** The `app-cloudflare-pages` block. Every field is required and no additional properties are allowed. */
export const AppCloudflarePagesSchema = Schema.Struct({
  domain: Domain,
  previews: Schema.Boolean.annotate({
    description:
      'If true, pull requests deploy an isolated "Preview" environment to https://<preview>.<project>.pages.dev/ through static-site-host.site without touching production.',
  }),
}).check(allowOnlyKeys(["domain", "previews"]));
export type AppCloudflarePagesConfig = Schema.Schema.Type<typeof AppCloudflarePagesSchema>;

/** The `jive` block, validated strictly (`onExcessProperty: "error"`) so unknown keys under `jive` or `app-cloudflare-pages` fail. */
export const JiveBlockSchema = Schema.Struct({
  cicd: Schema.OptionFromOptionalKey(CicdSchema),
  "app-cloudflare-pages": AppCloudflarePagesSchema,
}).check(allowOnlyKeys(["cicd", ABSTRACT_KEY]));

/** The `jive` block, as transitional `jive:cicd:get-config` prints it. */
export const JivePackageConfig = Schema.Struct({
  cicd: CicdSchema,
  "app-cloudflare-pages": AppCloudflarePagesSchema,
});
export type JivePackageConfig = Schema.Schema.Type<typeof JivePackageConfig>;

const BasePackageJsonSchema = makeJivePackageJsonSchema({
  "app-cloudflare-pages": AppCloudflarePagesSchema,
});

export const PackageJsonSchema = Schema.Struct({
  ...BasePackageJsonSchema.fields,
  jive: JiveBlockSchema,
}).check(
  Schema.makeFilter((manifest) =>
    Option.isSome(Option.fromUndefinedOr(manifest.scripts["jive:cicd:build:plan"])) || Option.isSome(manifest.jive.cicd)
      ? true
      : 'jive.cicd is required when scripts does not define "jive:cicd:build:plan"',
  ),
);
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
  if (!Object.hasOwn(packageJson.scripts, SITE_BUILD_SCRIPT)) {
    errors.push(`package.json scripts must define "${SITE_BUILD_SCRIPT}", which writes the built site into "${SITE_OUTPUT_DIR}/"`);
  }
  return errors;
}
