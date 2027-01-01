import { describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Duration, Effect, Fiber, Layer, Option, Result, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { gitBlobSha } from "../../common/git-blob";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { DomainHostImpl } from "../domain-host/impl";
import type { DnsRecordSet, DnsZone } from "../domain-host/interface";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { PackageImpl } from "../package/impl";
import { SiteImpl } from "../site/impl";
import type { BuiltFile } from "../site/interface";
import { StaticSiteHostImpl } from "../static-site-host/impl";
import type { SiteAddress, SiteBlob, SiteFileContent, SiteInfo, SitePreview, SitePublication } from "../static-site-host/interface";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl, candidateZonesFor, normalizeDnsName, relativeDnsNameInZone, stagingBatches } from "./impl";

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

function makePackageJson(input: { readonly previews: boolean; readonly maybeDomain: Option.Option<string> }) {
  const domain: unknown = Option.match(input.maybeDomain, { onNone: (): unknown => JSON.parse("null"), onSome: (value): unknown => value });
  return Effect.orDie(
    Schema.decodeUnknownEffect(PackageJsonSchema)({
      $schema: "./package.schema.json",
      name: "@jive-sh/docs",
      version: "0.1.0",
      license: "MIT",
      scripts: {
        ...Object.fromEntries(
          ["build:plan", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [
            `jive:cicd:${hook}`,
            `jive-app-cloudflare-pages cicd ${hook.replace(":", "-")}`,
          ]),
        ),
        build: "astro build",
      },
      jive: {
        "app-cloudflare-pages": { domain, previews: input.previews },
      },
    }),
  );
}

const mainContext: PipelineContext = {
  provider: "Github",
  repository: { owner: "Jive-sh", name: "docs" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};

const prContext: PipelineContext = {
  provider: "Github",
  repository: { owner: "Jive-sh", name: "docs" },
  sourceBranch: "feat/landing-rewrite",
  sourceCommitSha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

const ADDRESS: SiteAddress = { organization: "jive-sh", site: "Jive-sh/docs" };
const REVISION = "c0ffee0000000000000000000000000000000000";
const PREVIEW_REVISION = "beef000000000000000000000000000000000042";
const PREVIEW_URL = "https://pr-42.jive-sh-docs.pages.dev/";
const HEAD = "1111111111111111111111111111111111111111";
const TARGET_HOST = "jive-sh-docs.pages.dev";

const JIVE_ZONE: DnsZone = { id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };
const SUB_ZONE: DnsZone = { id: "sub.jive.sh", name: "sub.jive.sh", nameServers: ["ns1.cloudflare.com", "ns2.cloudflare.com"] };

const dnsRecordSet = (input: {
  readonly id: string;
  readonly zone: string;
  readonly name: string;
  readonly type: string;
  readonly values: ReadonlyArray<string>;
}): DnsRecordSet => ({
  ...input,
  maybeTtlSeconds: Option.none(),
});

const siteInfo = (maybeDomain: Option.Option<string>): SiteInfo => ({
  id: "jive-sh/docs",
  url: Option.match(maybeDomain, { onNone: () => `https://${TARGET_HOST}`, onSome: (domain) => `https://${domain}` }),
  maybeDomain,
  maybeRevision: Option.some(REVISION),
});

type Built = Readonly<Record<string, string | Uint8Array>>;
const SITE: Built = { "index.html": "<h1>docs</h1>", "_astro/app.js": "console.log(1)" };
const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? new TextEncoder().encode(value) : value);
const blobsOf = (built: Built): ReadonlyArray<SiteBlob> => Object.entries(built).map(([path, value]) => ({ path, sha: gitBlobSha(bytesOf(value)) }));
/** Simulates Cloudflare Pages' opaque 32-hex asset hash derived from `base64(bytes) + extWithoutDot`. */
const opaqueHostSha = (path: string, bytes: Uint8Array): string =>
  createHash("sha256").update(Buffer.from(bytes).toString("base64")).update(posix.extname(path).slice(1)).digest("hex").slice(0, 32);
const opaqueBlobsOf = (built: Built): ReadonlyArray<SiteBlob> =>
  Object.entries(built).map(([path, value]) => ({ path, sha: opaqueHostSha(path, bytesOf(value)) }));

type RecordSetSpec = { readonly zone: string; readonly name: string; readonly type: string; readonly values: ReadonlyArray<string> };

interface Scenario {
  readonly environment: string;
  readonly context: PipelineContext;
  readonly previews: boolean;
  readonly maybeDomain: Option.Option<string>;
  readonly built: Built;
  readonly published: Result.Result<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string>;
  readonly stage: (files: ReadonlyArray<SiteFileContent>) => Result.Result<ReadonlyArray<SiteBlob>, string>;
  readonly publish: Result.Result<string, string>;
  readonly publishPreview: Result.Result<SitePreview, string>;
  readonly publications: Arr.NonEmptyReadonlyArray<SitePublication>;
  readonly getSite: Result.Result<SiteInfo, string>;
  readonly setDomain: (domain: string) => Result.Result<SiteInfo, string>;
  readonly getZone: (zone: string) => Result.Result<Option.Option<DnsZone>, string>;
  readonly getRecordSet: (id: string) => Result.Result<Option.Option<DnsRecordSet>, string>;
  readonly createRecordSet: (spec: RecordSetSpec) => Result.Result<DnsRecordSet, string>;
  readonly updateRecordSet: (input: { readonly id: string; readonly values: ReadonlyArray<string> }) => Result.Result<DnsRecordSet, string>;
}

const FIRST_PRODUCTION: Scenario = {
  environment: "Production",
  context: mainContext,
  previews: true,
  maybeDomain: Option.none(),
  built: SITE,
  published: Result.succeed({ maybeHead: Option.none(), files: [] }),
  stage: (files) => Result.succeed(files.map(({ path, bytes }) => ({ path, sha: gitBlobSha(bytes) }))),
  publish: Result.succeed(REVISION),
  publishPreview: Result.succeed({ revision: PREVIEW_REVISION, url: PREVIEW_URL }),
  publications: [{ status: "served" }],
  getSite: Result.succeed(siteInfo(Option.none())),
  setDomain: (domain) => Result.succeed(siteInfo(Option.some(domain))),
  getZone: (zone) => (zone === "jive.sh" ? Result.succeed(Option.some(JIVE_ZONE)) : Result.succeed(Option.none())),
  getRecordSet: () => Result.succeed(Option.none()),
  createRecordSet: (spec) => Result.succeed(dnsRecordSet({ id: `${spec.zone.toLowerCase()}/${spec.name.toLowerCase()}/${spec.type.toLowerCase()}`, ...spec })),
  updateRecordSet: ({ id, values }) => Result.succeed(dnsRecordSet({ id, zone: "jive.sh", name: "docs", type: "CNAME", values })),
};

const PRODUCTION_WITH_DOMAIN: Scenario = {
  ...FIRST_PRODUCTION,
  maybeDomain: Option.some("docs.jive.sh"),
};

const PR_PREVIEW: Scenario = {
  ...PRODUCTION_WITH_DOMAIN,
  environment: "Preview",
  context: prContext,
};

type Call =
  | { readonly method: "check" | "blobs" }
  | { readonly method: "publishedFiles"; readonly site: SiteAddress }
  | { readonly method: "stageFiles" | "stagePreviewFiles"; readonly site: SiteAddress; readonly paths: ReadonlyArray<string>; readonly bytesMatch: boolean }
  | {
      readonly method: "publish";
      readonly site: SiteAddress;
      readonly files: ReadonlyArray<SiteBlob>;
      readonly message: string;
      readonly maybeExpectedHead: Option.Option<string>;
    }
  | {
      readonly method: "publishPreview";
      readonly site: SiteAddress;
      readonly branch: string;
      readonly files: ReadonlyArray<SiteBlob>;
      readonly message: string;
    }
  | { readonly method: "publication" | "previewPublication"; readonly site: SiteAddress; readonly revision: string }
  | { readonly method: "getSite"; readonly site: SiteAddress }
  | { readonly method: "setDomain"; readonly site: SiteAddress; readonly domain: string }
  | { readonly method: "getZone"; readonly organization: string; readonly zone: string }
  | { readonly method: "getRecordSet"; readonly organization: string; readonly id: string }
  | { readonly method: "createRecordSet"; readonly organization: string; readonly spec: RecordSetSpec }
  | { readonly method: "updateRecordSet"; readonly organization: string; readonly id: string; readonly values: ReadonlyArray<string> };

function deployWith(scenario: Scenario) {
  const calls: Array<Call> = [];
  const record = (call: Call) =>
    Effect.sync(() => {
      calls.push(call);
    });
  let publications = scenario.publications;
  const built: ReadonlyArray<BuiltFile> = Object.entries(scenario.built).map(([path, value]) => ({
    path,
    sha: gitBlobSha(bytesOf(value)),
    size: bytesOf(value).byteLength,
  }));
  const layers = Layer.mergeAll(
    PackageImpl.mockLayer({
      *load(): EffectGen<PackageJson, string> {
        return yield* makePackageJson({ previews: scenario.previews, maybeDomain: scenario.maybeDomain });
      },
    }),
    SiteImpl.mockLayer({
      *check() {
        yield* record({ method: "check" });
      },
      *blobs(): EffectGen<ReadonlyArray<BuiltFile>, string> {
        yield* record({ method: "blobs" });
        return built;
      },
      *contents(path: string): EffectGen<Uint8Array, string> {
        return bytesOf(Option.getOrThrow(Option.fromUndefinedOr(scenario.built[path])));
      },
    }),
    StaticSiteHostImpl.mockLayer({
      *get(site: SiteAddress) {
        yield* record({ method: "getSite", site });
        return yield* Effect.fromResult(scenario.getSite);
      },
      *setDomain(site: SiteAddress, domain: string) {
        yield* record({ method: "setDomain", site, domain });
        return yield* Effect.fromResult(scenario.setDomain(domain));
      },
      *publishedFiles(site: SiteAddress) {
        yield* record({ method: "publishedFiles", site });
        return yield* Effect.fromResult(scenario.published);
      },
      *stageFiles(site: SiteAddress, files: ReadonlyArray<SiteFileContent>) {
        const bytesMatch = files.every(
          ({ path, bytes }) => gitBlobSha(bytes) === gitBlobSha(bytesOf(Option.getOrThrow(Option.fromUndefinedOr(scenario.built[path])))),
        );
        yield* record({ method: "stageFiles", site, paths: files.map(({ path }) => path), bytesMatch });
        return yield* Effect.fromResult(scenario.stage(files));
      },
      *publish(
        site: SiteAddress,
        input: { readonly files: ReadonlyArray<SiteBlob>; readonly message: string; readonly maybeExpectedHead: Option.Option<string> },
      ) {
        yield* record({ method: "publish", site, ...input });
        return yield* Effect.fromResult(scenario.publish);
      },
      *publication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
        yield* record({ method: "publication", site, revision });
        const [answer, ...later] = publications;
        if (Arr.isReadonlyArrayNonEmpty(later)) publications = later;
        return answer;
      },
      *stagePreviewFiles(site: SiteAddress, files: ReadonlyArray<SiteFileContent>) {
        const bytesMatch = files.every(
          ({ path, bytes }) => gitBlobSha(bytes) === gitBlobSha(bytesOf(Option.getOrThrow(Option.fromUndefinedOr(scenario.built[path])))),
        );
        yield* record({ method: "stagePreviewFiles", site, paths: files.map(({ path }) => path), bytesMatch });
        return yield* Effect.fromResult(scenario.stage(files));
      },
      *publishPreview(site: SiteAddress, input: { readonly branch: string; readonly files: ReadonlyArray<SiteBlob>; readonly message: string }) {
        yield* record({ method: "publishPreview", site, ...input });
        return yield* Effect.fromResult(scenario.publishPreview);
      },
      *previewPublication(site: SiteAddress, revision: string): EffectGen<SitePublication, string> {
        yield* record({ method: "previewPublication", site, revision });
        const [answer, ...later] = publications;
        if (Arr.isReadonlyArrayNonEmpty(later)) publications = later;
        return answer;
      },
    }),
    DomainHostImpl.mockLayer({
      *getZone(organization: string, zone: string) {
        yield* record({ method: "getZone", organization, zone });
        return yield* Effect.fromResult(scenario.getZone(zone));
      },
      *getRecordSet(organization: string, id: string) {
        yield* record({ method: "getRecordSet", organization, id });
        return yield* Effect.fromResult(scenario.getRecordSet(id));
      },
      *createRecordSet(organization: string, spec: RecordSetSpec) {
        yield* record({ method: "createRecordSet", organization, spec });
        return yield* Effect.fromResult(scenario.createRecordSet(spec));
      },
      *updateRecordSet(organization: string, input: { readonly id: string; readonly values: ReadonlyArray<string> }) {
        yield* record({ method: "updateRecordSet", organization, ...input });
        return yield* Effect.fromResult(scenario.updateRecordSet(input));
      },
    }),
  );
  const deploy = pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppCloudflarePagesModules.Deployer> {
        yield* (yield* appCloudflarePagesModules.Deployer).deploy({ environment: scenario.environment, context: scenario.context });
      })(),
    ),
    Effect.provide(pipe(DeployerImpl.Layer, Layer.provide(layers))),
  );
  return pipe(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(deploy);
      for (let step = 0; step <= Duration.toMillis(BUILD_TIMEOUT) / Duration.toMillis(BUILD_POLL_INTERVAL) + 1; step += 1) {
        yield* TestClock.adjust(BUILD_POLL_INTERVAL);
      }
      return { result: yield* Fiber.join(fiber), calls };
    }),
    Effect.provide(TestClock.layer()),
  );
}

const methods = (calls: ReadonlyArray<Call>) => calls.map(({ method }) => method);

describe("production deploy without custom domain", () => {
  test("stages every file, publishes on nothing, waits until served, and makes zero custom-domain or domain-host calls", function* () {
    const { result, calls } = yield* deployWith({ ...FIRST_PRODUCTION, publications: [{ status: "building" }, { status: "served" }] });
    expect(result).toEqual(Result.void);
    expect(calls).toEqual([
      { method: "check" },
      { method: "blobs" },
      { method: "publishedFiles", site: ADDRESS },
      { method: "stageFiles", site: ADDRESS, paths: Object.keys(SITE), bytesMatch: true },
      {
        method: "publish",
        site: ADDRESS,
        files: blobsOf(SITE),
        message: "Deploy Jive-sh/docs@1a2b3c4d5e6f708192a3b4c5d6e7f80912345678 to Production",
        maybeExpectedHead: Option.none(),
      },
      { method: "publication", site: ADDRESS, revision: REVISION },
      { method: "publication", site: ADDRESS, revision: REVISION },
    ]);
  });

  test("a later production deploy stages only changed contents once each and passes expectedHead", function* () {
    const built = { ...SITE, "index.html": "<h1>new</h1>", "copy.html": "<h1>new</h1>" };
    const { result, calls } = yield* deployWith({
      ...FIRST_PRODUCTION,
      built,
      published: Result.succeed({ maybeHead: Option.some(HEAD), files: blobsOf(SITE) }),
    });
    expect(result).toEqual(Result.void);
    expect(calls.filter((call) => call.method === "stageFiles")).toEqual([{ method: "stageFiles", site: ADDRESS, paths: ["index.html"], bytesMatch: true }]);
    expect(Option.getOrThrow(Arr.findFirst(calls, ({ method }) => method === "publish"))).toMatchObject({
      files: blobsOf(built),
      maybeExpectedHead: Option.some(HEAD),
    });
  });

  test("forwards opaque 32-hex host SHAs verbatim to publish and keeps identical bytes with different extensions distinct", function* () {
    const built = { "index.html": "<h1>same</h1>", "copy.html": "<h1>same</h1>", "note.txt": "<h1>same</h1>", "_astro/app.js": "console.log(1)" };
    const { result, calls } = yield* deployWith({
      ...FIRST_PRODUCTION,
      built,
      published: Result.succeed({ maybeHead: Option.some(HEAD), files: opaqueBlobsOf(SITE) }),
      stage: (files) => Result.succeed(files.map(({ path, bytes }) => ({ path, sha: opaqueHostSha(path, bytes) }))),
    });
    expect(result).toEqual(Result.void);
    expect(calls.filter((call) => call.method === "stageFiles")).toEqual([
      { method: "stageFiles", site: ADDRESS, paths: ["index.html", "note.txt", "_astro/app.js"], bytesMatch: true },
    ]);
    const expectedFiles = opaqueBlobsOf(built);
    const indexSha = opaqueHostSha("index.html", bytesOf(built["index.html"]));
    const copySha = opaqueHostSha("copy.html", bytesOf(built["copy.html"]));
    const noteSha = opaqueHostSha("note.txt", bytesOf(built["note.txt"]));
    expect(indexSha).not.toBe(gitBlobSha(bytesOf(built["index.html"])));
    expect(indexSha).toBe(copySha);
    expect(indexSha).not.toBe(noteSha);
    expect(Option.getOrThrow(Arr.findFirst(calls, ({ method }) => method === "publish"))).toMatchObject({
      files: expectedFiles,
      maybeExpectedHead: Option.some(HEAD),
    });
  });

  test("refuses production publish when stageFiles omits a staged path", function* () {
    const { result, calls } = yield* deployWith({
      ...FIRST_PRODUCTION,
      stage: (files) => Result.succeed(files.slice(0, 1).map(({ path, bytes }) => ({ path, sha: opaqueHostSha(path, bytes) }))),
    });
    expect(result).toEqual(Result.fail("Jive-sh/docs's host did not return a staged blob for _astro/app.js; nothing was published"));
    expect(calls.some((call) => call.method === "publish")).toBe(false);
  });

  test("refuses a production deploy on a PULL_REQUEST event before touching the host", function* () {
    const { result, calls } = yield* deployWith({ ...FIRST_PRODUCTION, context: prContext });
    expect(result).toEqual(
      Result.fail('Refusing production deploy to "Production" on a PULL_REQUEST event: pull requests may only deploy to the isolated "Preview" environment'),
    );
    expect(calls).toEqual([]);
  });

  test("fails when Cloudflare Pages build fails or times out", function* () {
    const failed = yield* deployWith({ ...FIRST_PRODUCTION, publications: [{ status: "building" }, { status: "failed", reason: "Assets rejected." }] });
    expect(failed.result).toEqual(Result.fail(`Cloudflare Pages could not build ${REVISION}: Assets rejected.`));

    const timedOut = yield* deployWith({ ...FIRST_PRODUCTION, publications: [{ status: "building" }] });
    expect(timedOut.result).toEqual(Result.fail(`Cloudflare Pages had not finished building ${REVISION} after ${Duration.format(BUILD_TIMEOUT)}`));
  });
});

describe("production deploy with custom domain and DNS reconciliation", () => {
  test("publishes first, attaches missing custom domain, walks suffixes under least-privilege zone grant, and creates CNAME recordSet", function* () {
    const noDocsZone = Result.fail('repository:1444982662 has no grant of "read" on the zone "docs.jive.sh"');
    const { result, calls } = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.none())),
      getZone: (zone) => (zone === "jive.sh" ? Result.succeed(Option.some(JIVE_ZONE)) : noDocsZone),
      getRecordSet: () => Result.succeed(Option.none()),
    });
    expect(result).toEqual(Result.void);
    expect(methods(calls)).toEqual([
      "check",
      "blobs",
      "publishedFiles",
      "stageFiles",
      "publish",
      "publication",
      "getSite",
      "setDomain",
      "getZone",
      "getZone",
      "getRecordSet",
      "createRecordSet",
    ]);
    expect(calls.slice(6)).toEqual([
      { method: "getSite", site: ADDRESS },
      { method: "setDomain", site: ADDRESS, domain: "docs.jive.sh" },
      { method: "getZone", organization: "jive-sh", zone: "docs.jive.sh" },
      { method: "getZone", organization: "jive-sh", zone: "jive.sh" },
      { method: "getRecordSet", organization: "jive-sh", id: "jive.sh/docs/cname" },
      { method: "createRecordSet", organization: "jive-sh", spec: { zone: "jive.sh", name: "docs", type: "CNAME", values: [TARGET_HOST] } },
    ]);
  });

  test("replaces differing Pages custom domain and updates existing CNAME recordSet from jive-sh.github.io to jive-sh-docs.pages.dev", function* () {
    const { result, calls } = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("old-docs.jive.sh"))),
      getRecordSet: () =>
        Result.succeed(Option.some(dnsRecordSet({ id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh.github.io"] }))),
    });
    expect(result).toEqual(Result.void);
    expect(calls.slice(6)).toEqual([
      { method: "getSite", site: ADDRESS },
      { method: "setDomain", site: ADDRESS, domain: "docs.jive.sh" },
      { method: "getZone", organization: "jive-sh", zone: "docs.jive.sh" },
      { method: "getZone", organization: "jive-sh", zone: "jive.sh" },
      { method: "getRecordSet", organization: "jive-sh", id: "jive.sh/docs/cname" },
      { method: "updateRecordSet", organization: "jive-sh", id: "jive.sh/docs/cname", values: [TARGET_HOST] },
    ]);
  });

  test("is idempotent: skips setDomain and DNS writes when custom domain and CNAME recordSet already match", function* () {
    const { result, calls } = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("DOCS.JIVE.SH"))),
      getRecordSet: () =>
        Result.succeed(Option.some(dnsRecordSet({ id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: [`${TARGET_HOST}.`] }))),
    });
    expect(result).toEqual(Result.void);
    expect(methods(calls.slice(0, 6))).toEqual(["check", "blobs", "publishedFiles", "stageFiles", "publish", "publication"]);
    expect(methods(calls.slice(6))).toEqual(["getSite", "getZone", "getZone", "getRecordSet"]);
  });

  test("updates existing CNAME recordSet when it holds multiple values", function* () {
    const multi = dnsRecordSet({ id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: [TARGET_HOST, "other.example"] });
    const { result, calls } = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getRecordSet: () => Result.succeed(Option.some(multi)),
    });
    expect(result).toEqual(Result.void);
    expect(calls.slice(7)).toEqual([
      { method: "getZone", organization: "jive-sh", zone: "docs.jive.sh" },
      { method: "getZone", organization: "jive-sh", zone: "jive.sh" },
      { method: "getRecordSet", organization: "jive-sh", id: "jive.sh/docs/cname" },
      { method: "updateRecordSet", organization: "jive-sh", id: "jive.sh/docs/cname", values: [TARGET_HOST] },
    ]);
  });

  test("selects a delegated sub-zone before checking its parent zone", function* () {
    const { result, calls } = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      maybeDomain: Option.some("docs.sub.jive.sh"),
      getSite: Result.succeed(siteInfo(Option.some("docs.sub.jive.sh"))),
      getZone: (zone) => (zone === "sub.jive.sh" ? Result.succeed(Option.some(SUB_ZONE)) : Result.succeed(Option.none())),
      getRecordSet: () => Result.succeed(Option.none()),
    });
    expect(result).toEqual(Result.void);
    expect(calls.slice(7)).toEqual([
      { method: "getZone", organization: "jive-sh", zone: "docs.sub.jive.sh" },
      { method: "getZone", organization: "jive-sh", zone: "sub.jive.sh" },
      { method: "getRecordSet", organization: "jive-sh", id: "sub.jive.sh/docs/cname" },
      { method: "createRecordSet", organization: "jive-sh", spec: { zone: "sub.jive.sh", name: "docs", type: "CNAME", values: [TARGET_HOST] } },
    ]);
  });

  test("reconciles an apex CNAME recordSet under canonical id <zone>/@/cname with relative name @", function* () {
    const { result, calls } = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      maybeDomain: Option.some("jive.sh"),
      getSite: Result.succeed(siteInfo(Option.some("jive.sh"))),
      getRecordSet: () => Result.succeed(Option.none()),
    });
    expect(result).toEqual(Result.void);
    expect(calls.slice(7)).toEqual([
      { method: "getZone", organization: "jive-sh", zone: "jive.sh" },
      { method: "getRecordSet", organization: "jive-sh", id: "jive.sh/@/cname" },
      { method: "createRecordSet", organization: "jive-sh", spec: { zone: "jive.sh", name: "@", type: "CNAME", values: [TARGET_HOST] } },
    ]);
  });

  test("fails CI hard when static-site-host.site get or update (administer) is refused", function* () {
    const getFailed = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.fail("static-site-host.site get refused"),
    });
    expect(getFailed.result).toEqual(Result.fail("static-site-host.site get refused"));
    expect(getFailed.calls.some((call) => call.method === "getZone")).toBe(false);

    const setFailed = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.none())),
      setDomain: () => Result.fail('Cannot attach custom domain "docs.jive.sh" on Jive-sh/docs: missing "administer" grant'),
    });
    expect(setFailed.result).toEqual(Result.fail('Cannot attach custom domain "docs.jive.sh" on Jive-sh/docs: missing "administer" grant'));
    expect(setFailed.calls.some((call) => call.method === "getZone")).toBe(false);
  });

  test("fails CI hard when no matching DNS zone exists or all zone lookups are refused", function* () {
    const missing = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getZone: () => Result.succeed(Option.none()),
    });
    expect(missing.result).toEqual(
      Result.fail(
        "No DNS zone matching \"docs.jive.sh\" was found in jive-sh's domain-host (checked docs.jive.sh, jive.sh). Ensure the zone exists in jive-sh's domain-host connector and is within its reach.",
      ),
    );

    const refused = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getZone: (zone) => Result.fail(`has no grant of "read" on the zone "${zone}"`),
    });
    expect(refused.result).toEqual(
      Result.fail(
        'Cannot resolve DNS zone for "docs.jive.sh" in jive-sh\'s domain-host (checked docs.jive.sh, jive.sh): has no grant of "read" on the zone "docs.jive.sh"; has no grant of "read" on the zone "jive.sh"',
      ),
    );
  });

  test("fails CI hard when getRecordSet, createRecordSet, or updateRecordSet is refused or hits a server-side CNAME conflict", function* () {
    const getFailed = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getRecordSet: () => Result.fail('has no grant of "read" on the recordSet "jive.sh/docs/cname"'),
    });
    expect(getFailed.result).toEqual(Result.fail('has no grant of "read" on the recordSet "jive.sh/docs/cname"'));
    expect(getFailed.calls.some((call) => call.method === "createRecordSet" || call.method === "updateRecordSet")).toBe(false);

    const createFailed = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getRecordSet: () => Result.succeed(Option.none()),
      createRecordSet: () => Result.fail('has no grant of "write" on the recordSet "jive.sh/docs/cname"'),
    });
    expect(createFailed.result).toEqual(Result.fail('has no grant of "write" on the recordSet "jive.sh/docs/cname"'));

    const conflictFailed = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getRecordSet: () => Result.succeed(Option.none()),
      createRecordSet: () => Result.fail('Conflicting A record set already exists at "docs" in zone "jive.sh" (jive.sh/docs/a)'),
    });
    expect(conflictFailed.result).toEqual(Result.fail('Conflicting A record set already exists at "docs" in zone "jive.sh" (jive.sh/docs/a)'));

    const existingCname = dnsRecordSet({ id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh.github.io"] });
    const updateFailed = yield* deployWith({
      ...PRODUCTION_WITH_DOMAIN,
      getSite: Result.succeed(siteInfo(Option.some("docs.jive.sh"))),
      getRecordSet: () => Result.succeed(Option.some(existingCname)),
      updateRecordSet: () => Result.fail('has no grant of "write" on the recordSet "jive.sh/docs/cname"'),
    });
    expect(updateFailed.result).toEqual(Result.fail('has no grant of "write" on the recordSet "jive.sh/docs/cname"'));
  });
});

describe("isolated PR preview deploy", () => {
  test("uses only preview operations even with a custom domain, never touching production, site domain, or domain-host", function* () {
    const built = { ...SITE, "copy.html": "<h1>docs</h1>" };
    const { result, calls } = yield* deployWith({ ...PR_PREVIEW, built, publications: [{ status: "building" }, { status: "served" }] });
    expect(result).toEqual(Result.void);
    expect(methods(calls)).toEqual(["check", "blobs", "stagePreviewFiles", "publishPreview", "previewPublication", "previewPublication"]);
    expect(calls).toEqual([
      { method: "check" },
      { method: "blobs" },
      { method: "stagePreviewFiles", site: ADDRESS, paths: ["index.html", "_astro/app.js"], bytesMatch: true },
      {
        method: "publishPreview",
        site: ADDRESS,
        branch: "pr-42",
        files: blobsOf(built),
        message: "Preview Jive-sh/docs@9f8e7d6c5b4a39281706f5e4d3c2b1a098765432 (pr-42)",
      },
      { method: "previewPublication", site: ADDRESS, revision: PREVIEW_REVISION },
      { method: "previewPublication", site: ADDRESS, revision: PREVIEW_REVISION },
    ]);
  });

  test("forwards opaque 32-hex host SHAs verbatim to publishPreview and keeps identical bytes with different extensions distinct", function* () {
    const built = { "index.html": "<h1>docs</h1>", "copy.html": "<h1>docs</h1>", "note.txt": "<h1>docs</h1>", "_astro/app.js": "console.log(1)" };
    const { result, calls } = yield* deployWith({
      ...PR_PREVIEW,
      built,
      stage: (files) => Result.succeed(files.map(({ path, bytes }) => ({ path, sha: opaqueHostSha(path, bytes) }))),
    });
    expect(result).toEqual(Result.void);
    expect(calls.filter((call) => call.method === "stagePreviewFiles")).toEqual([
      { method: "stagePreviewFiles", site: ADDRESS, paths: ["index.html", "note.txt", "_astro/app.js"], bytesMatch: true },
    ]);
    const expectedFiles = opaqueBlobsOf(built);
    const indexSha = opaqueHostSha("index.html", bytesOf(built["index.html"]));
    const copySha = opaqueHostSha("copy.html", bytesOf(built["copy.html"]));
    const noteSha = opaqueHostSha("note.txt", bytesOf(built["note.txt"]));
    expect(indexSha).not.toBe(gitBlobSha(bytesOf(built["index.html"])));
    expect(indexSha).toBe(copySha);
    expect(indexSha).not.toBe(noteSha);
    expect(Option.getOrThrow(Arr.findFirst(calls, ({ method }) => method === "publishPreview"))).toMatchObject({
      branch: "pr-42",
      files: expectedFiles,
    });
  });

  test("refuses Preview deploy when previews are disabled", function* () {
    const { result, calls } = yield* deployWith({ ...PR_PREVIEW, previews: false });
    expect(result).toEqual(Result.fail("Preview deployments are disabled for this package (jive.app-cloudflare-pages.previews is false)"));
    expect(calls).toEqual([]);
  });

  test("refuses Preview deploy if the preview branch matches the production branch", function* () {
    const { result, calls } = yield* deployWith({ ...PR_PREVIEW, context: mainContext });
    expect(result).toEqual(Result.fail('Preview deploy refused: preview branch "main" matches the production branch "main"'));
    expect(calls).toEqual([]);
  });

  test("fails when a Cloudflare Pages preview build fails", function* () {
    const { result } = yield* deployWith({ ...PR_PREVIEW, publications: [{ status: "failed", reason: "Preview rejected." }] });
    expect(result).toEqual(Result.fail(`Cloudflare Pages could not build preview ${PREVIEW_REVISION}: Preview rejected.`));
  });
});

describe("DNS helpers", () => {
  buntest("candidateZonesFor walks suffixes most-specific first down to 2 labels", () => {
    expect(candidateZonesFor("docs.jive.sh")).toEqual(["docs.jive.sh", "jive.sh"]);
    expect(candidateZonesFor("a.b.jive.sh.")).toEqual(["a.b.jive.sh", "b.jive.sh", "jive.sh"]);
    expect(candidateZonesFor("jive.sh")).toEqual(["jive.sh"]);
  });

  buntest("normalizeDnsName and relativeDnsNameInZone normalize case, trailing dots, apex, and subdomains", () => {
    expect(normalizeDnsName("  Docs.Jive.Sh. ")).toBe("docs.jive.sh");
    expect(relativeDnsNameInZone("jive.sh", "jive.sh")).toBe("@");
    expect(relativeDnsNameInZone("JIVE.SH.", "jive.sh.")).toBe("@");
    expect(relativeDnsNameInZone("docs.jive.sh", "jive.sh")).toBe("docs");
    expect(relativeDnsNameInZone("Docs.Jive.Sh.", "Jive.Sh.")).toBe("docs");
    expect(relativeDnsNameInZone("a.b.jive.sh", "jive.sh")).toBe("a.b");
    expect(relativeDnsNameInZone("docs.sub.jive.sh", "sub.jive.sh")).toBe("docs");
  });
});

describe("stagingBatches", () => {
  const sized = (sizes: ReadonlyArray<number>) => sizes.map((size, n) => ({ path: `f${n}`, size }));
  const shape = (sizes: ReadonlyArray<number>) => stagingBatches(sized(sizes)).map((batch) => batch.map(({ path }) => path));
  const { mostStagedBytes: most, mostStagedFiles } = siteFileLimits;

  buntest.each<{ readonly name: string; readonly sizes: ReadonlyArray<number>; readonly batches: ReadonlyArray<ReadonlyArray<string>> }>([
    { name: "nothing", sizes: [], batches: [] },
    { name: "one call's worth exactly", sizes: [most / 2, most / 2], batches: [["f0", "f1"]] },
    { name: "a byte over one call", sizes: [most / 2, most / 2, 1], batches: [["f0", "f1"], ["f2"]] },
    { name: "a file of exactly one call's bytes", sizes: [1, most, 1], batches: [["f0"], ["f1"], ["f2"]] },
  ])("splits $name by bytes", ({ sizes, batches }) => {
    expect(shape(sizes)).toEqual(batches.map((batch) => [...batch]));
  });

  buntest("splits by count, keeping the site's order", () => {
    const batches = stagingBatches(sized(Array.from({ length: mostStagedFiles * 2 + 1 }, () => 0)));
    expect(batches.map((batch) => batch.length)).toEqual([mostStagedFiles, mostStagedFiles, 1]);
  });
});
