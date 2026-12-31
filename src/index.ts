/**
 * The public surface of this abstract: the package.json shape a Cloudflare Pages site extending it must have, its URL
 * derivation helpers, and its scaffold. The hooks themselves ship as the `jive-app-cloudflare-pages` command.
 */
export {
  ABSTRACT_KEY,
  AppCloudflarePagesSchema,
  DEFAULT_DEPLOY_BRANCH,
  DEFAULT_DEPLOY_ENVIRONMENT,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_RUNNER,
  JiveBlockSchema,
  JivePackageConfig,
  PREVIEW_DEPLOY_ENVIRONMENT,
  PackageJsonSchema,
  SITE_BUILD_SCRIPT,
  SITE_OUTPUT_DIR,
  crossFieldErrors,
  previewsEnabled,
  resolvedSiteDeployTarget,
  siteDeployTarget,
  type AppCloudflarePagesConfig,
  type DeployTarget,
  type PackageJson,
} from "./internal/public/manifest";
export { scaffoldFiles, type ScaffoldFiles, type ScaffoldInput } from "./internal/public/scaffold";
export { cloudflarePagesPreviewUrl, cloudflarePagesProductionUrl, cloudflarePagesProjectName, previewBranchName } from "./internal/public/site-url";
