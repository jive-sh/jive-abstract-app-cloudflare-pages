import { describe, expect, test as buntest } from "bun:test";
import { Array as Arr, Duration, Effect, Fiber, Layer, Option, Result, Schema, pipe } from "effect";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";
import { siteFileLimits } from "jive-resource-provider-static-site-host";
import { gitBlobSha } from "../../common/git-blob";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { PackageImpl } from "../package/impl";
import { SiteImpl } from "../site/impl";
import type { BuiltFile } from "../site/interface";
import { StaticSiteHostImpl } from "../static-site-host/impl";
import type { SiteAddress, SiteBlob, SitePreview, SitePublication } from "../static-site-host/interface";
import { BUILD_POLL_INTERVAL, BUILD_TIMEOUT, DeployerImpl, stagingBatches } from "./impl";

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

function makePackageJson(previews = true) {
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
        "app-cloudflare-pages": { buildScript: "build", outputDir: "dist", domain: "docs.jive.sh", previews },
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

type Built = Readonly<Record<string, string | Uint8Array>>;
const SITE: Built = { "index.html": "<h1>docs</h1>", "_astro/app.js": "console.log(1)" };
const bytesOf = (value: string | Uint8Array): Uint8Array => (typeof value === "string" ? new TextEncoder().encode(value) : value);
const blobsOf = (built: Built): ReadonlyArray<SiteBlob> => Object.entries(built).map(([path, value]) => ({ path, sha: gitBlobSha(bytesOf(value)) }));

interface Scenario {
  readonly environment: string;
  readonly context: PipelineContext;
  readonly previews: boolean;
  readonly built: Built;
  readonly published: Result.Result<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string>;
  readonly stage: (files: ReadonlyArray<{ readonly path: string }>) => Result.Result<void, string>;
  readonly publish: Result.Result<string, string>;
  readonly publishPreview: Result.Result<SitePreview, string>;
  readonly publications: Arr.NonEmptyReadonlyArray<SitePublication>;
}

const FIRST_PRODUCTION: Scenario = {
  environment: "Production",
  context: mainContext,
  previews: true,
  built: SITE,
  published: Result.succeed({ maybeHead: Option.none(), files: [] }),
  stage: () => Result.void,
  publish: Result.succeed(REVISION),
  publishPreview: Result.succeed({ revision: PREVIEW_REVISION, url: PREVIEW_URL }),
  publications: [{ status: "served" }],
};

const PR_PREVIEW: Scenario = {
  ...FIRST_PRODUCTION,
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
  | { readonly method: "publication" | "previewPublication"; readonly site: SiteAddress; readonly revision: string };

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
        return yield* makePackageJson(scenario.previews);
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
      *contents(_config, path: string): EffectGen<Uint8Array, string> {
        return bytesOf(Option.getOrThrow(Option.fromUndefinedOr(scenario.built[path])));
      },
    }),
    StaticSiteHostImpl.mockLayer({
      *publishedFiles(site: SiteAddress) {
        yield* record({ method: "publishedFiles", site });
        return yield* Effect.fromResult(scenario.published);
      },
      *stageFiles(site: SiteAddress, files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>) {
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
      *stagePreviewFiles(site: SiteAddress, files: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array }>) {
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

describe("production deploy", () => {
  test("a first production deploy stages every file, publishes on nothing, and waits until served", function* () {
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

describe("isolated PR preview deploy", () => {
  test("uses only preview operations (stagePreviewFiles, publishPreview, previewPublication) and never calls publishedFiles or publish", function* () {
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
