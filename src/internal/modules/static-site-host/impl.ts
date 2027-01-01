import { Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { appCloudflarePagesModules } from "../index";
import type { IStaticSiteHost, SiteAddress, SiteBlob, SiteFileContent, SiteInfo, SitePreview, SitePublication } from "./interface";

/** The resource every action here is on, as `jive org <organization> on` names it. */
export const SITE_RESOURCE = "static-site-host.site";

const formatIssue = SchemaIssue.makeFormatterDefault();

const Blob = Schema.Struct({ path: Schema.String, sha: Schema.String });
const Missing = Schema.Struct({ status: Schema.Literal("missing") });
const SiteResourceWire = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  domain: Schema.OptionFromNullOr(Schema.String),
  revision: Schema.OptionFromNullOr(Schema.String),
});
const SiteFound = Schema.Union([Schema.Struct({ status: Schema.Literal("found"), resource: SiteResourceWire }), Missing]);
const SiteReady = Schema.Union([Schema.Struct({ status: Schema.Literal("ready"), resource: SiteResourceWire }), Missing]);
const PublishedFiles = Schema.Union([
  Schema.Struct({ status: Schema.Literal("found"), headSha: Schema.OptionFromNullOr(Schema.String), files: Schema.Array(Blob) }),
  Missing,
]);
const Staged = Schema.Union([Schema.Struct({ status: Schema.Literal("staged"), files: Schema.Array(Blob) }), Missing]);
const Published = Schema.Union([Schema.Struct({ status: Schema.Literal("published"), revision: Schema.String }), Missing]);
const PreviewPublished = Schema.Union([Schema.Struct({ status: Schema.Literal("published"), revision: Schema.String, url: Schema.NonEmptyString }), Missing]);
const Publication = Schema.Union([
  Schema.Struct({ status: Schema.Literal("building") }),
  Schema.Struct({ status: Schema.Literal("served") }),
  Schema.Struct({ status: Schema.Literal("failed"), reason: Schema.String }),
  Missing,
]);
/** `expectedHeadSha` as the connector takes it: null for a site with nothing published. */
const encodeExpectedHead = Schema.encodeSync(Schema.Struct({ expectedHeadSha: Schema.OptionFromNullOr(Schema.String) }));

const toSiteInfo = (resource: Schema.Schema.Type<typeof SiteResourceWire>): SiteInfo => ({
  id: resource.id,
  url: resource.url,
  maybeDomain: resource.domain,
  maybeRevision: resource.revision,
});

const missingSite = ({ organization, site }: SiteAddress): string =>
  `${organization}'s static site host has no site ${site}: Cloudflare Pages isn't set up on it. The organization's deploy sets it up (sites.setup) for each site it declares`;

const base64Of = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

export class StaticSiteHostImpl
  extends implementing(appCloudflarePagesModules.StaticSiteHost).uses(appCloudflarePagesModules.JiveCli)
  implements IStaticSiteHost
{
  *get(site: SiteAddress): EffectGen<SiteInfo, string> {
    const answer = yield* this.act({ site, action: "get", input: {}, schema: SiteFound });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return toSiteInfo(answer.resource);
  }

  *setDomain(site: SiteAddress, domain: string): EffectGen<SiteInfo, string> {
    const jiveCli = this.dependencies.JiveCli;
    const raw = yield* pipe(
      Effect.gen(function* () {
        return yield* jiveCli.on({
          organization: site.organization,
          resource: SITE_RESOURCE,
          action: "update",
          input: { id: site.site, changes: { domain } },
        });
      }),
      Effect.mapError(
        (error) =>
          `Cannot attach custom domain "${domain}" on ${site.site} (${SITE_RESOURCE} update requires the "administer" permission on "${site.site}"): ${error}`,
      ),
    );
    const answer = yield* pipe(
      Schema.decodeUnknownEffect(SiteReady)(raw),
      Effect.mapError((e) => `${SITE_RESOURCE} update answered in a shape this abstract doesn't read: ${formatIssue(e.issue)}`),
    );
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return toSiteInfo(answer.resource);
  }

  *publishedFiles(site: SiteAddress): EffectGen<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string> {
    const answer = yield* this.act({ site, action: "publishedFiles", input: {}, schema: PublishedFiles });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return { maybeHead: answer.headSha, files: answer.files };
  }

  *stageFiles(site: SiteAddress, files: ReadonlyArray<SiteFileContent>): EffectGen<ReadonlyArray<SiteBlob>, string> {
    return yield* this.stageWithAction(site, "stageFiles", files);
  }

  *publish(
    site: SiteAddress,
    input: { readonly files: ReadonlyArray<SiteBlob>; readonly message: string; readonly maybeExpectedHead: Option.Option<string> },
  ): EffectGen<string, string> {
    const answer = yield* this.act({
      site,
      action: "publish",
      input: { files: input.files, message: input.message, ...encodeExpectedHead({ expectedHeadSha: input.maybeExpectedHead }) },
      schema: Published,
    });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return answer.revision;
  }

  *publication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
    const answer = yield* this.act({ site, action: "publication", input: { revision }, schema: Publication });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return answer;
  }

  *stagePreviewFiles(site: SiteAddress, files: ReadonlyArray<SiteFileContent>): EffectGen<ReadonlyArray<SiteBlob>, string> {
    return yield* this.stageWithAction(site, "stagePreviewFiles", files);
  }

  *publishPreview(
    site: SiteAddress,
    input: { readonly branch: string; readonly files: ReadonlyArray<SiteBlob>; readonly message: string },
  ): EffectGen<SitePreview, string> {
    const answer = yield* this.act({
      site,
      action: "publishPreview",
      input: { branch: input.branch, files: input.files, message: input.message },
      schema: PreviewPublished,
    });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return { revision: answer.revision, url: answer.url };
  }

  *previewPublication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
    const answer = yield* this.act({ site, action: "previewPublication", input: { revision }, schema: Publication });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    return answer;
  }

  private *stageWithAction(
    site: SiteAddress,
    action: "stageFiles" | "stagePreviewFiles",
    files: ReadonlyArray<SiteFileContent>,
  ): EffectGen<ReadonlyArray<SiteBlob>, string> {
    const answer = yield* this.act({
      site,
      action,
      input: { files: files.map(({ path, bytes }) => ({ path, contentBase64: base64Of(bytes) })) },
      schema: Staged,
    });
    if (answer.status === "missing") return yield* Effect.fail(missingSite(site));
    const requestedPaths = new Set(files.map(({ path }) => path));
    const returned = new Map<string, string>();
    for (const file of answer.files) {
      if (!requestedPaths.has(file.path)) {
        return yield* Effect.fail(`${site.site}'s host answered an unexpected staged file ${file.path}; nothing was published`);
      }
      if (returned.has(file.path)) {
        return yield* Effect.fail(`${site.site}'s host answered duplicate staged file ${file.path}; nothing was published`);
      }
      const sha = file.sha.trim();
      if (sha.length === 0) {
        return yield* Effect.fail(`${site.site}'s host answered a blank blob hash for staged file ${file.path}; nothing was published`);
      }
      returned.set(file.path, sha);
    }
    const staged: Array<SiteBlob> = [];
    for (const { path } of files) {
      const maybeSha = Option.fromUndefinedOr(returned.get(path));
      if (Option.isNone(maybeSha)) {
        return yield* Effect.fail(`${site.site}'s host omitted staged file ${path}; nothing was published`);
      }
      staged.push({ path, sha: maybeSha.value });
    }
    return staged;
  }

  /** Runs one action on the site and decodes what it answered, failing on an answer of another shape. */
  private *act<S extends Schema.Top & { readonly DecodingServices: never }>(input: {
    readonly site: SiteAddress;
    readonly action: string;
    readonly input: object;
    readonly schema: S;
  }): EffectGen<S["Type"], string> {
    const answer = yield* this.dependencies.JiveCli.on({
      organization: input.site.organization,
      resource: SITE_RESOURCE,
      action: input.action,
      input: { id: input.site.site, ...input.input },
    });
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema)(answer),
      Effect.mapError((e) => `${SITE_RESOURCE} ${input.action} answered in a shape this abstract doesn't read: ${formatIssue(e.issue)}`),
    );
  }
}
