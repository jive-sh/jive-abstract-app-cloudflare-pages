import { Effect, Option, type Layer } from "effect";
import { AuditBuildTargetMode, AuditPhaseTrigger, BaseAuditMode, defineAuditCommand, type AuditPhase } from "jive-abstract-library";
import { ABSTRACT_PACKAGE_NAME } from "../../common/constants";
import { layerLive } from "../../common/layer";
import { appCloudflarePagesModules } from "../../modules";
import { validateAppCloudflarePagesManifest } from "../../modules/package/impl";
import { PackageJsonSchema, SITE_OUTPUT_DIR } from "../../public/manifest";

/**
 * Reusable `AuditPhase` that verifies the built Cloudflare Pages site output has `dist/index.html` and contains only
 * regular files and directories (no symlinks or `.git` metadata).
 */
export const siteAuditPhase: AuditPhase<Layer.Success<typeof layerLive>> = {
  id: "cloudflare-pages-site",
  timingStep: "audit:site",
  trigger: AuditPhaseTrigger.Always(),
  run: () =>
    Effect.gen(function* () {
      yield* (yield* appCloudflarePagesModules.Package).load();
      yield* (yield* appCloudflarePagesModules.Site).check();
      yield* Effect.log(`${SITE_OUTPUT_DIR} is ready to deploy`);
    }),
};

export const audit = defineAuditCommand({
  abstraction: ABSTRACT_PACKAGE_NAME,
  description:
    "validate package.json and package.schema.json, type-check, test, lint and format-check the package's own code, then verify the built site is ready to deploy",
  layer: layerLive,
  maybeManifest: Option.some({
    schema: PackageJsonSchema,
    maybeJsonSchema: Option.none(),
    validate: validateAppCloudflarePagesManifest,
  }),
  globalInputMatchers: [],
  lintExtensions: [],
  phases: [siteAuditPhase],
  buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
  baseAuditMode: BaseAuditMode.DelegateToLibraryCli(),
});
