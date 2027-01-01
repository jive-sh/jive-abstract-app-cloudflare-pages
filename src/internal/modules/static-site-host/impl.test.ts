import { describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { gitBlobSha } from "../../common/git-blob";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { JiveCliImpl } from "../jive-cli/impl";
import type { OrganizationAction } from "../jive-cli/interface";
import { SITE_RESOURCE, StaticSiteHostImpl } from "./impl";
import type { IStaticSiteHost } from "./interface";

/** StaticSiteHostImpl against a recording of Jive's command line: production and isolated preview operations. */

const site = { organization: "jive-sh", site: "jive-sh/docs" };
const index = new TextEncoder().encode("<h1>docs</h1>");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);

function host<A>(answers: ReadonlyArray<unknown>, use: (host: IStaticSiteHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  let remaining = answers;
  const layer = pipe(
    StaticSiteHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          const [answer, ...rest] = remaining;
          remaining = rest;
          return answer;
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppCloudflarePagesModules.StaticSiteHost> {
        return yield* use(yield* appCloudflarePagesModules.StaticSiteHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

function refusingHost<A>(reason: string, use: (host: IStaticSiteHost) => EffectGen<A, string>) {
  const asked: Array<OrganizationAction> = [];
  const layer = pipe(
    StaticSiteHostImpl.Layer,
    Layer.provide(
      JiveCliImpl.mockLayer({
        *on(action: OrganizationAction): EffectGen<unknown, string> {
          asked.push(action);
          return yield* Effect.fail(reason);
        },
      }),
    ),
  );
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppCloudflarePagesModules.StaticSiteHost> {
        return yield* use(yield* appCloudflarePagesModules.StaticSiteHost);
      })(),
    ),
    Effect.provide(layer),
    Effect.map((result) => ({ result, asked })),
    Effect.runPromise,
  );
}

const on = (action: string, input: object): OrganizationAction => ({
  organization: "jive-sh",
  resource: SITE_RESOURCE,
  action,
  input: { id: "jive-sh/docs", ...input },
});
const MISSING = expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("jive-sh's static site host has no site jive-sh/docs") });

describe("production operations", () => {
  test("get reads site metadata including custom domain, decoding null domain/revision as Option.none()", async () => {
    const attachedResource = { id: "jive-sh/docs", url: "https://docs.jive.sh", domain: "docs.jive.sh", revision: "rev-1" };
    const attached = await host([{ status: "found", resource: attachedResource }], (sites) => sites.get(site));
    expect(attached.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: { id: "jive-sh/docs", url: "https://docs.jive.sh", maybeDomain: Option.some("docs.jive.sh"), maybeRevision: Option.some("rev-1") },
      }),
    );
    expect(attached.asked).toEqual([on("get", {})]);

    const bareResource = { id: "jive-sh/docs", url: "https://jive-sh-docs.pages.dev", domain: JSON.parse("null"), revision: JSON.parse("null") };
    const bare = await host([{ status: "found", resource: bareResource }], (sites) => sites.get(site));
    expect(bare.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: { id: "jive-sh/docs", url: "https://jive-sh-docs.pages.dev", maybeDomain: Option.none(), maybeRevision: Option.none() },
      }),
    );
    expect((await host([{ status: "missing" }], (sites) => sites.get(site))).result).toEqual(MISSING);
  });

  test("setDomain updates the custom domain via static-site-host.site update and surfaces administer refusals clearly", async () => {
    const updatedResource = { id: "jive-sh/docs", url: "https://docs.jive.sh", domain: "docs.jive.sh", revision: "rev-1" };
    const updated = await host([{ status: "ready", resource: updatedResource }], (sites) => sites.setDomain(site, "docs.jive.sh"));
    expect(updated.result).toEqual(
      expect.objectContaining({
        _tag: "Success",
        success: { id: "jive-sh/docs", url: "https://docs.jive.sh", maybeDomain: Option.some("docs.jive.sh"), maybeRevision: Option.some("rev-1") },
      }),
    );
    expect(updated.asked).toEqual([on("update", { changes: { domain: "docs.jive.sh" } })]);
    expect((await host([{ status: "missing" }], (sites) => sites.setDomain(site, "docs.jive.sh"))).result).toEqual(MISSING);

    const refused = await refusingHost('repository:1444982662 has no grant of "administer" on the site "jive-sh/docs"', (sites) =>
      sites.setDomain(site, "docs.jive.sh"),
    );
    expect(refused.result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining('static-site-host.site update requires the "administer" permission on "jive-sh/docs"'),
      }),
    );
  });

  test("publishedFiles reads headSha and files, decoding null headSha as Option.none()", async () => {
    const files = [{ path: "index.html", sha: gitBlobSha(index) }];
    const { result, asked } = await host([{ status: "found", headSha: "c".repeat(40), files }], (sites) => sites.publishedFiles(site));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { maybeHead: Option.some("c".repeat(40)), files } }));
    expect(asked).toEqual([on("publishedFiles", {})]);

    const first = await host([{ status: "found", headSha: JSON.parse("null"), files: [] }], (sites) => sites.publishedFiles(site));
    expect(first.result).toEqual(expect.objectContaining({ _tag: "Success", success: { maybeHead: Option.none(), files: [] } }));
  });

  test("stageFiles sends base64 bytes and returns validated host-supplied blobs (40-hex git SHA or opaque 32-hex hash)", async () => {
    const files = [
      { path: "index.html", bytes: index },
      { path: "logo.png", bytes: png },
    ];
    const gitBlobs = files.map(({ path, bytes }) => ({ path, sha: gitBlobSha(bytes) }));
    const { result, asked } = await host([{ status: "staged", files: gitBlobs }], (sites) => sites.stageFiles(site, files));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: gitBlobs }));
    expect(asked).toEqual([
      on("stageFiles", {
        files: [
          { path: "index.html", contentBase64: Buffer.from(index).toString("base64") },
          { path: "logo.png", contentBase64: Buffer.from(png).toString("base64") },
        ],
      }),
    ]);

    const opaqueBlobs = [
      { path: "index.html", sha: "a".repeat(32) },
      { path: "logo.png", sha: "b".repeat(32) },
    ];
    const reorderedFiles = [
      { path: "logo.png", sha: ` ${"b".repeat(32)} ` },
      { path: "index.html", sha: "a".repeat(32) },
    ];
    const reordered = await host([{ status: "staged", files: reorderedFiles }], (sites) => sites.stageFiles(site, files));
    expect(reordered.result).toEqual(expect.objectContaining({ _tag: "Success", success: opaqueBlobs }));
  });

  test("stageFiles refuses missing, unexpected, duplicate paths or blank sha values", async () => {
    const files = [
      { path: "index.html", bytes: index },
      { path: "logo.png", bytes: png },
    ];
    const omitted = await host([{ status: "staged", files: [{ path: "index.html", sha: "a".repeat(32) }] }], (sites) => sites.stageFiles(site, files));
    expect(omitted.result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("omitted staged file logo.png") }));

    const extraFiles = [
      { path: "index.html", sha: "a".repeat(32) },
      { path: "logo.png", sha: "b".repeat(32) },
      { path: "extra.txt", sha: "c".repeat(32) },
    ];
    const extra = await host([{ status: "staged", files: extraFiles }], (sites) => sites.stageFiles(site, files));
    expect(extra.result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("unexpected staged file extra.txt") }));

    const duplicateFiles = [
      { path: "index.html", sha: "a".repeat(32) },
      { path: "index.html", sha: "b".repeat(32) },
    ];
    const duplicate = await host([{ status: "staged", files: duplicateFiles }], (sites) => sites.stageFiles(site, files));
    expect(duplicate.result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("duplicate staged file index.html") }));

    for (const blankSha of ["", "   "]) {
      const blankFiles = [
        { path: "index.html", sha: blankSha },
        { path: "logo.png", sha: "b".repeat(32) },
      ];
      const { result } = await host([{ status: "staged", files: blankFiles }], (sites) => sites.stageFiles(site, files));
      expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("blank blob hash for staged file index.html") }));
    }
  });

  test("publish sends files, message, and expectedHeadSha", async () => {
    const files = [{ path: "index.html", sha: gitBlobSha(index) }];
    const { result, asked } = await host([{ status: "published", revision: "d".repeat(40) }], (sites) =>
      sites.publish(site, { files, message: "Deploy", maybeExpectedHead: Option.some("c".repeat(40)) }),
    );
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: "d".repeat(40) }));
    expect(asked).toEqual([on("publish", { files, message: "Deploy", expectedHeadSha: "c".repeat(40) })]);
  });

  test("publication reads building, served, failed, and missing", async () => {
    for (const answer of [{ status: "building" }, { status: "served" }, { status: "failed", reason: "Pages build failed." }]) {
      const { result, asked } = await host([answer], (sites) => sites.publication(site, "rev-1"));
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
      expect(asked).toEqual([on("publication", { revision: "rev-1" })]);
    }
    expect((await host([{ status: "missing" }], (sites) => sites.publication(site, "rev-1"))).result).toEqual(MISSING);
  });
});

describe("isolated preview operations", () => {
  test("stagePreviewFiles sends base64 bytes and returns validated host-supplied blobs, refusing invalid answers", async () => {
    const files = [{ path: "index.html", bytes: index }];
    const opaqueBlobs = [{ path: "index.html", sha: "f".repeat(32) }];
    const { result, asked } = await host([{ status: "staged", files: opaqueBlobs }], (sites) => sites.stagePreviewFiles(site, files));
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: opaqueBlobs }));
    expect(asked).toEqual([
      on("stagePreviewFiles", {
        files: [{ path: "index.html", contentBase64: Buffer.from(index).toString("base64") }],
      }),
    ]);
    expect((await host([{ status: "missing" }], (sites) => sites.stagePreviewFiles(site, files))).result).toEqual(MISSING);
    expect((await host([{ status: "staged", files: [] }], (sites) => sites.stagePreviewFiles(site, files))).result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("omitted staged file index.html") }),
    );
    expect((await host([{ status: "staged", files: [{ path: "index.html", sha: "  " }] }], (sites) => sites.stagePreviewFiles(site, files))).result).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("blank blob hash for staged file index.html") }),
    );
  });

  test("publishPreview sends branch, files, and message and returns revision and isolated preview URL", async () => {
    const files = [{ path: "index.html", sha: gitBlobSha(index) }];
    const { result, asked } = await host([{ status: "published", revision: "prev-123", url: "https://pr-42.jive-sh-docs.pages.dev/" }], (sites) =>
      sites.publishPreview(site, { branch: "pr-42", files, message: "Preview jive-sh/docs@abc (pr-42)" }),
    );
    expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: { revision: "prev-123", url: "https://pr-42.jive-sh-docs.pages.dev/" } }));
    expect(asked).toEqual([on("publishPreview", { branch: "pr-42", files, message: "Preview jive-sh/docs@abc (pr-42)" })]);
    const missing = await host([{ status: "missing" }], (sites) => sites.publishPreview(site, { branch: "pr-42", files, message: "Preview" }));
    expect(missing.result).toEqual(MISSING);
  });

  test("previewPublication reads building, served, failed, and missing", async () => {
    for (const answer of [{ status: "building" }, { status: "served" }, { status: "failed", reason: "Preview failed." }]) {
      const { result, asked } = await host([answer], (sites) => sites.previewPublication(site, "prev-123"));
      expect(result).toEqual(expect.objectContaining({ _tag: "Success", success: answer }));
      expect(asked).toEqual([on("previewPublication", { revision: "prev-123" })]);
    }
    expect((await host([{ status: "missing" }], (sites) => sites.previewPublication(site, "prev-123"))).result).toEqual(MISSING);
  });
});
