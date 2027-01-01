import { Array as Arr, Duration, Effect, Option, Result } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { PREVIEW_ENVIRONMENT, isEnvironment, type PipelineContext } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { posix } from "node:path";
import { ABSTRACT_KEY, SITE_OUTPUT_DIR, previewsEnabled, resolvedSiteDeployTarget } from "../../public/manifest";
import { cloudflarePagesProjectName, previewBranchName } from "../../public/site-url";
import { appCloudflarePagesModules } from "../index";
import type { DnsZone } from "../domain-host/interface";
import type { BuiltFile } from "../site/interface";
import type { SiteAddress, SiteBlob, SiteFileContent, SitePublication } from "../static-site-host/interface";
import type { DeployInput, IDeployer } from "./interface";

/** How often the deploy asks whether Cloudflare Pages serves the deployed revision, and how long it waits in all. */
export const BUILD_POLL_INTERVAL = Duration.seconds(5);
export const BUILD_TIMEOUT = Duration.minutes(10);

/** Normalizes a DNS hostname for case-insensitive comparison without trailing dots. */
export function normalizeDnsName(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Relative DNS record name for `domain` inside `zone` (`"@"` when `domain` is the zone apex, otherwise the lowercase
 * prefix stripped of `.${normalizedZone}`).
 */
export function relativeDnsNameInZone(domain: string, zone: string): string {
  const normalizedZone = normalizeDnsName(zone);
  const normalizedDomain = normalizeDnsName(domain);
  if (normalizedDomain === "" || normalizedDomain === "@" || normalizedDomain === normalizedZone) return "@";
  if (normalizedDomain.endsWith(`.${normalizedZone}`)) return normalizedDomain.slice(0, -(normalizedZone.length + 1));
  return normalizedDomain;
}

/**
 * Candidate DNS zone names for `domain`, ordered most-specific first (e.g. `"docs.jive.sh"` -> `["docs.jive.sh", "jive.sh"]`),
 * stopping at 2-label parent zones. Walking suffixes via `domain-host.zone get` lets deploy jobs hold a least-privilege
 * grant scoped strictly to the target zone rather than a wildcard `*` zone-list grant.
 */
export function candidateZonesFor(domain: string): ReadonlyArray<string> {
  const labels = normalizeDnsName(domain)
    .split(".")
    .filter((label) => label.length > 0);
  const candidates: Array<string> = [];
  for (let start = 0; start <= labels.length - 2; start += 1) {
    candidates.push(labels.slice(start).join("."));
  }
  return candidates;
}

/**
 * Deduplication key for staging a built file: pairs its content hash with its POSIX filename extension so hosts whose
 * asset hashes depend on extension (such as Cloudflare Pages BLAKE3 hashes) keep identical bytes under different
 * extensions distinct while still avoiding duplicate uploads of identical same-extension files.
 */
export function stagingKey(file: { readonly path: string; readonly sha: string }): string {
  return `${file.sha}\0${posix.extname(file.path)}`;
}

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
function limitsProblem(files: ReadonlyArray<BuiltFile>): Option.Option<string> {
  const { mostFiles, mostStagedBytes, longestPath } = siteFileLimits;
  if (files.length > mostFiles) return Option.some(`${SITE_OUTPUT_DIR} holds ${files.length} files, more than the ${mostFiles} a site may have`);
  return Option.orElse(
    Option.map(
      Arr.findFirst(files, ({ size }) => size > mostStagedBytes),
      ({ path, size }) => `${SITE_OUTPUT_DIR}/${path} is ${size} bytes, larger than the ${mostStagedBytes} a file of a site may be`,
    ),
    () =>
      Option.map(
        Arr.findFirst(files, ({ path }) => path.length > longestPath),
        ({ path }) => `${SITE_OUTPUT_DIR}/${path.slice(0, 100)}… has a path longer than the ${longestPath} characters a file of a site may have`,
      ),
  );
}

export class DeployerImpl
  extends implementing(appCloudflarePagesModules.Deployer).uses(
    appCloudflarePagesModules.Package,
    appCloudflarePagesModules.Site,
    appCloudflarePagesModules.StaticSiteHost,
    appCloudflarePagesModules.DomainHost,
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
      const built = yield* this.prepareSite();
      const site = this.siteAddress(context);
      const toStage = Arr.dedupeWith(built, (left, right) => stagingKey(left) === stagingKey(right));
      const stagedShas = yield* this.stageAll({ site, toStage, totalFiles: built.length, label: `preview (${branch})`, mode: "preview" });
      const files = yield* this.resolvePublishFiles({ site, built, shasByKey: stagedShas });

      const preview = yield* StaticSiteHost.publishPreview(site, {
        branch,
        files,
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

    const built = yield* this.prepareSite();
    const site = this.siteAddress(context);
    yield* Effect.log(`Reading what ${site.site} serves, through ${site.organization}'s static site host`);
    const served = yield* StaticSiteHost.publishedFiles(site);
    const knownByKey = new Map(served.files.map((file) => [stagingKey(file), file.sha]));
    const uncached = built.filter((file) => !knownByKey.has(stagingKey(file)));
    const toStage = Arr.dedupeWith(uncached, (left, right) => stagingKey(left) === stagingKey(right));
    const stagedShas = yield* this.stageAll({ site, toStage, totalFiles: built.length, label: site.site, mode: "production" });
    const files = yield* this.resolvePublishFiles({ site, built, shasByKey: new Map([...knownByKey, ...stagedShas]) });

    const revision = yield* StaticSiteHost.publish(site, {
      files,
      message: `Deploy ${site.site}@${context.sourceCommitSha} to ${environment}`,
      maybeExpectedHead: served.maybeHead,
    });
    yield* Effect.log(`${site.site} is published at ${revision} for ${environment}; waiting for Cloudflare Pages to serve it`);
    const publication = yield* this.awaitPublication({ site, revision, mode: "production" });
    if (publication.status === "failed") return yield* Effect.fail(`Cloudflare Pages could not build ${revision}: ${publication.reason}`);
    yield* Effect.log(`Cloudflare Pages serves ${revision}`);

    if (Option.isSome(config.domain)) {
      yield* this.reconcileCustomDomain({ site, repository: context.repository, domain: config.domain.value });
    }
  }

  /**
   * Idempotently attaches `domain` on Cloudflare Pages (`static-site-host.site`) and reconciles the hostname+type-scoped
   * DNS `CNAME` record set (`<zone>/<relativeName>/cname -> <project>.pages.dev`) via `domain-host.recordSet`. Fails
   * hard if either step cannot complete.
   */
  private *reconcileCustomDomain(input: {
    readonly site: SiteAddress;
    readonly repository: PipelineContext["repository"];
    readonly domain: string;
  }): EffectGen<void, string> {
    const { StaticSiteHost, DomainHost } = this.dependencies;
    const { site, repository, domain } = input;
    const normalizedDomain = normalizeDnsName(domain);
    const targetHost = `${cloudflarePagesProjectName(repository)}.pages.dev`;

    const currentSite = yield* StaticSiteHost.get(site);
    if (Option.exists(currentSite.maybeDomain, (attached) => normalizeDnsName(attached) === normalizedDomain)) {
      yield* Effect.log(`Custom domain ${domain} is already attached to ${site.site} on Cloudflare Pages`);
    } else {
      yield* Effect.log(`Attaching custom domain ${domain} to ${site.site} on Cloudflare Pages`);
      yield* StaticSiteHost.setDomain(site, domain);
      yield* Effect.log(`Attached custom domain ${domain} to ${site.site} on Cloudflare Pages`);
    }

    const zone = yield* this.resolveZone(site.organization, domain);
    const relativeName = relativeDnsNameInZone(domain, zone.name);
    const recordSetId = `${normalizeDnsName(zone.name)}/${relativeName}/cname`;
    const maybeExisting = yield* DomainHost.getRecordSet(site.organization, recordSetId);
    if (Option.isSome(maybeExisting)) {
      const existing = maybeExisting.value;
      if (existing.values.length === 1 && Option.exists(Arr.head(existing.values), (value) => normalizeDnsName(value) === normalizeDnsName(targetHost))) {
        yield* Effect.log(`DNS CNAME ${domain} -> ${targetHost} is already configured in zone ${zone.name} (${recordSetId})`);
        return;
      }
      yield* Effect.log(`Updating DNS CNAME ${domain} (${recordSetId}) from [${existing.values.join(", ")}] to ${targetHost}`);
      yield* DomainHost.updateRecordSet(site.organization, { id: existing.id, values: [targetHost] });
      yield* Effect.log(`Updated DNS CNAME ${domain} -> ${targetHost} (${recordSetId})`);
      return;
    }

    yield* Effect.log(`Creating DNS CNAME ${domain} -> ${targetHost} (${recordSetId})`);
    yield* DomainHost.createRecordSet(site.organization, { zone: zone.name, name: relativeName, type: "CNAME", values: [targetHost] });
    yield* Effect.log(`Created DNS CNAME ${domain} -> ${targetHost} (${recordSetId})`);
  }

  /**
   * Walks domain suffixes most-specific first via `domain-host.zone get` so a least-privilege grant on the owning zone
   * (e.g. `jive.sh`) succeeds even when narrower sub-zone probes (e.g. `docs.jive.sh`) are refused or missing. Fails
   * hard with the collected refusal(s) when no candidate zone resolves.
   */
  private *resolveZone(organization: string, domain: string): EffectGen<DnsZone, string> {
    const { DomainHost } = this.dependencies;
    const candidates = candidateZonesFor(domain);
    const refusals: Array<string> = [];
    for (const candidate of candidates) {
      const attempt = yield* Effect.result(
        Effect.gen(function* () {
          return yield* DomainHost.getZone(organization, candidate);
        }),
      );
      if (Result.isFailure(attempt)) {
        refusals.push(attempt.failure);
        continue;
      }
      if (Option.isSome(attempt.success)) return attempt.success.value;
    }
    if (refusals.length > 0) {
      return yield* Effect.fail(
        `Cannot resolve DNS zone for "${domain}" in ${organization}'s domain-host (checked ${candidates.join(", ")}): ${refusals.join("; ")}`,
      );
    }
    return yield* Effect.fail(
      `No DNS zone matching "${domain}" was found in ${organization}'s domain-host (checked ${candidates.join(", ")}). Ensure the zone exists in ${organization}'s domain-host connector and is within its reach.`,
    );
  }

  private siteAddress(context: DeployInput["context"]): SiteAddress {
    const { owner, name } = context.repository;
    return { organization: owner.toLowerCase(), site: `${owner}/${name}` };
  }

  private *prepareSite(): EffectGen<ReadonlyArray<BuiltFile>, string> {
    const { Site } = this.dependencies;
    yield* Site.check();
    const built = yield* Site.blobs();
    const maybeProblem = limitsProblem(built);
    if (Option.isSome(maybeProblem)) return yield* Effect.fail(maybeProblem.value);
    return built;
  }

  private *stageAll(input: {
    readonly site: SiteAddress;
    readonly toStage: ReadonlyArray<BuiltFile>;
    readonly totalFiles: number;
    readonly label: string;
    readonly mode: "production" | "preview";
  }): EffectGen<ReadonlyMap<string, string>, string> {
    const { Site, StaticSiteHost } = this.dependencies;
    const batches = stagingBatches(input.toStage);
    const hostShasByKey = new Map<string, string>();
    yield* Effect.log(
      `${input.toStage.length} of ${input.totalFiles} files in ${SITE_OUTPUT_DIR} to stage for ${input.label}${batches.length > 0 ? ` in ${batches.length} call${batches.length === 1 ? "" : "s"}` : ""}`,
    );
    for (const [index, batch] of batches.entries()) {
      const files: Array<SiteFileContent> = [];
      for (const { path } of batch) files.push({ path, bytes: yield* Site.contents(path) });
      let staged: ReadonlyArray<SiteBlob>;
      if (input.mode === "preview") {
        staged = yield* StaticSiteHost.stagePreviewFiles(input.site, files);
      } else {
        staged = yield* StaticSiteHost.stageFiles(input.site, files);
      }
      const stagedByPath = new Map(staged.map(({ path, sha }) => [path, sha]));
      for (const file of batch) {
        const maybeHostSha = Option.fromUndefinedOr(stagedByPath.get(file.path));
        if (Option.isNone(maybeHostSha)) {
          return yield* Effect.fail(`${input.site.site}'s host did not return a staged blob for ${file.path}; nothing was published`);
        }
        hostShasByKey.set(stagingKey(file), maybeHostSha.value);
      }
      yield* Effect.log(`Staged ${batch.length} files (${index + 1} of ${batches.length})`);
    }
    return hostShasByKey;
  }

  private *resolvePublishFiles(input: {
    readonly site: SiteAddress;
    readonly built: ReadonlyArray<BuiltFile>;
    readonly shasByKey: ReadonlyMap<string, string>;
  }): EffectGen<ReadonlyArray<SiteBlob>, string> {
    const files: Array<SiteBlob> = [];
    for (const file of input.built) {
      const maybeSha = Option.fromUndefinedOr(input.shasByKey.get(stagingKey(file)));
      if (Option.isNone(maybeSha)) {
        return yield* Effect.fail(`${input.site.site}'s host did not return a staged blob for ${file.path}; nothing was published`);
      }
      files.push({ path: file.path, sha: maybeSha.value });
    }
    return files;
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
