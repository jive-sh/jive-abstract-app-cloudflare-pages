import { Array as Arr, Duration, Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { PREVIEW_ENVIRONMENT, isEnvironment } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { ABSTRACT_KEY, previewsEnabled, resolvedSiteDeployTarget, type AppCloudflarePagesConfig } from "../../public/manifest";
import { previewBranchName } from "../../public/site-url";
import { appCloudflarePagesModules } from "../index";
import type { BuiltFile } from "../site/interface";
import type { SiteAddress, SitePublication } from "../static-site-host/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy asks whether Cloudflare Pages serves the deployed revision, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

/**
 * The files to stage, split into calls each within what one staging call carries (`siteFileLimits`), in the
 * site's order. Each file must fit one call on its own; `deploy` refuses a site with one that doesn't first.
 */
export function stagingBatches<File extends { readonly size: number }>(files: ReadonlyArray<File>): ReadonlyArray<ReadonlyArray<File>> {
  const batches: Array<Array<File>> = [];
  let batch: Array<File> = [];
  let bytes = 0;
  for (const file of files) {
    if (batch.length > 0 && (batch.length >= siteFileLimits.mostStagedFiles || bytes + file.size > siteFileLimits.mostStagedBytes)) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Why the built site can't be deployed within `siteFileLimits`, or none. */
function limitsProblem(config: AppCloudflarePagesConfig, files: ReadonlyArray<BuiltFile>): Option.Option<string> {
  const { mostFiles, mostStagedBytes, longestPath } = siteFileLimits;
  if (files.length > mostFiles) return Option.some(`${config.outputDir} holds ${files.length} files, more than the ${mostFiles} a site may have`);
  return Option.orElse(
    Option.map(
      Arr.findFirst(files, ({ size }) => size > mostStagedBytes),
      ({ path, size }) => `${config.outputDir}/${path} is ${size} bytes, larger than the ${mostStagedBytes} a file of a site may be`,
    ),
    () =>
      Option.map(
        Arr.findFirst(files, ({ path }) => path.length > longestPath),
        ({ path }) => `${config.outputDir}/${path.slice(0, 100)}… has a path longer than the ${longestPath} characters a file of a site may have`,
      ),
  );
}

export class DeployerImpl
  extends implementing(appCloudflarePagesModules.Deployer).uses(
    appCloudflarePagesModules.Package,
    appCloudflarePagesModules.Site,
    appCloudflarePagesModules.StaticSiteHost,
  )
  implements IDeployer
{
  *deploy(input: DeployInput): EffectGen<void, string> {
    const { Package, StaticSiteHost } = this.dependencies;
    const { context, environment } = input;
    const packageJson = yield* Package.load();
    const config = packageJson.jive[ABSTRACT_KEY];
    const maybeTarget = resolvedSiteDeployTarget(packageJson.jive.cicd);
    const isPreview = isEnvironment(environment, PREVIEW_ENVIRONMENT);

    if (isPreview) {
      if (!previewsEnabled({ config, maybeCicd: packageJson.jive.cicd })) {
        return yield* Effect.fail(`Preview deployments are disabled for this package (jive.${ABSTRACT_KEY}.previews is false)`);
      }
      const branch = previewBranchName(context);
      if (Option.exists(maybeTarget, (target) => target.branch === branch)) {
        return yield* Effect.fail(
          `Preview deploy refused: preview branch "${branch}" matches the production branch "${Option.getOrThrow(maybeTarget).branch}"`,
        );
      }
      const built = yield* this.prepareSite(config);
      const site = this.siteAddress(context);
      const toStage = Arr.dedupeWith(built, (left, right) => left.sha === right.sha);
      yield* this.stageAll({ site, config, toStage, totalFiles: built.length, label: `preview (${branch})`, mode: "preview" });

      const preview = yield* StaticSiteHost.publishPreview(site, {
        branch,
        files: built.map(({ path, sha }) => ({ path, sha })),
        message: `Preview ${site.site}@${context.sourceCommitSha} (${branch})`,
      });
      yield* Effect.log(`${site.site} preview is published at ${preview.url} (${preview.revision}); waiting for Cloudflare Pages to serve it`);
      const publication = yield* this.awaitPublication({ site, revision: preview.revision, mode: "preview" });
      if (publication.status === "failed") return yield* Effect.fail(`Cloudflare Pages could not build preview ${preview.revision}: ${publication.reason}`);
      yield* Effect.log(`Cloudflare Pages serves preview ${preview.revision} at ${preview.url}`);
      return;
    }

    if (Option.isNone(maybeTarget) || maybeTarget.value.environment !== environment) {
      return yield* Effect.fail(
        `"${environment}" is not the environment this package deploys its site to${Option.isSome(maybeTarget) ? ` ("${maybeTarget.value.environment}")` : "; cicd.deploy.branches deploys nothing"}`,
      );
    }
    if (context.event.type === "PULL_REQUEST") {
      return yield* Effect.fail(
        `Refusing production deploy to "${environment}" on a PULL_REQUEST event: pull requests may only deploy to the isolated "Preview" environment`,
      );
    }

    const built = yield* this.prepareSite(config);
    const site = this.siteAddress(context);
    yield* Effect.log(`Reading what ${site.site} serves, through ${site.organization}'s static site host`);
    const served = yield* StaticSiteHost.publishedFiles(site);
    const known = new Set(served.files.map(({ sha }) => sha));
    const toStage = Arr.dedupeWith(
      built.filter(({ sha }) => !known.has(sha)),
      (left, right) => left.sha === right.sha,
    );
    yield* this.stageAll({ site, config, toStage, totalFiles: built.length, label: site.site, mode: "production" });

    const revision = yield* StaticSiteHost.publish(site, {
      files: built.map(({ path, sha }) => ({ path, sha })),
      message: `Deploy ${site.site}@${context.sourceCommitSha} to ${environment}`,
      maybeExpectedHead: served.maybeHead,
    });
    yield* Effect.log(`${site.site} is published at ${revision} for ${environment}; waiting for Cloudflare Pages to serve it`);
    const publication = yield* this.awaitPublication({ site, revision, mode: "production" });
    if (publication.status === "failed") return yield* Effect.fail(`Cloudflare Pages could not build ${revision}: ${publication.reason}`);
    yield* Effect.log(`Cloudflare Pages serves ${revision}`);
  }

  private siteAddress(context: DeployInput["context"]): SiteAddress {
    const { owner, name } = context.repository;
    return { organization: owner.toLowerCase(), site: `${owner}/${name}` };
  }

  private *prepareSite(config: AppCloudflarePagesConfig): EffectGen<ReadonlyArray<BuiltFile>, string> {
    const { Site } = this.dependencies;
    yield* Site.check(config);
    const built = yield* Site.blobs(config);
    const maybeProblem = limitsProblem(config, built);
    if (Option.isSome(maybeProblem)) return yield* Effect.fail(maybeProblem.value);
    return built;
  }

  private *stageAll(input: {
    readonly site: SiteAddress;
    readonly config: AppCloudflarePagesConfig;
    readonly toStage: ReadonlyArray<BuiltFile>;
    readonly totalFiles: number;
    readonly label: string;
    readonly mode: "production" | "preview";
  }): EffectGen<void, string> {
    const { Site, StaticSiteHost } = this.dependencies;
    const batches = stagingBatches(input.toStage);
    yield* Effect.log(
      `${input.toStage.length} of ${input.totalFiles} files in ${input.config.outputDir} to stage for ${input.label}${batches.length > 0 ? ` in ${batches.length} call${batches.length === 1 ? "" : "s"}` : ""}`,
    );
    for (const [index, batch] of batches.entries()) {
      const files: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [];
      for (const { path } of batch) files.push({ path, bytes: yield* Site.contents(input.config, path) });
      if (input.mode === "preview") {
        yield* StaticSiteHost.stagePreviewFiles(input.site, files);
      } else {
        yield* StaticSiteHost.stageFiles(input.site, files);
      }
      yield* Effect.log(`Staged ${batch.length} files (${index + 1} of ${batches.length})`);
    }
  }

  /** Asks until Cloudflare Pages serves `revision` or fails to build it, for at most `BUILD_TIMEOUT`. */
  private *awaitPublication(input: {
    readonly site: SiteAddress;
    readonly revision: string;
    readonly mode: "production" | "preview";
  }): EffectGen<SitePublication, string> {
    const { StaticSiteHost } = this.dependencies;
    const deadline = Duration.toMillis(BUILD_TIMEOUT);
    let waited = 0;
    for (;;) {
      const publication =
        input.mode === "preview"
          ? yield* StaticSiteHost.previewPublication(input.site, input.revision)
          : yield* StaticSiteHost.publication(input.site, input.revision);
      if (publication.status !== "building") return publication;
      if (waited >= deadline) return yield* Effect.fail(`Cloudflare Pages had not finished building ${input.revision} after ${Duration.format(BUILD_TIMEOUT)}`);
      yield* Effect.sleep(BUILD_POLL_INTERVAL);
      waited += Duration.toMillis(BUILD_POLL_INTERVAL);
    }
  }
}
