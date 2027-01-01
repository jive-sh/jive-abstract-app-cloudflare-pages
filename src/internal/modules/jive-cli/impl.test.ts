import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { readFileSync } from "node:fs";
import { gitBlobSha } from "../../common/git-blob";
import { DomainHostImpl } from "../domain-host/impl";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { StaticSiteHostImpl } from "../static-site-host/impl";
import { JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";

const site = { organization: "jive-sh", site: "jive-sh/docs" };
const id = site.site;
const domain = "docs.jive.sh";
const path = "index.html";
const bytes = new TextEncoder().encode("docs");
const files = [{ path, sha: gitBlobSha(bytes) }];
const staged = { status: "staged", files };
const upload = { id, files: [{ path, contentBase64: "ZG9jcw==" }] };
const served = { status: "served" };
const resource = { id, domain, revision: "r1", url: "https://docs.jive.sh/" };
const recordId = "jive.sh/docs/cname";
const values = ["jive-sh-docs.pages.dev"];
const spec = { zone: "jive.sh", name: "docs", type: "CNAME", values };
const ready = { status: "ready", resource: { id: recordId, ...spec, ttlSeconds: 300 } };
const preview = { branch: "pr-42", files, message: "Preview" };
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const calls = [
  { target: "static-site-host.site", action: "published-files", input: { id }, answer: { status: "found", headSha: "r0", files: [] } },
  { target: "static-site-host.site", action: "stage-files", input: upload, answer: staged },
  {
    target: "static-site-host.site",
    action: "publish",
    input: { id, files, message: "Publish", expectedHeadSha: "r0" },
    answer: { status: "published", revision: "r1" },
  },
  { target: "static-site-host.site", action: "publication", input: { id, revision: "r1" }, answer: served },
  { target: "static-site-host.site", action: "get", input: { id }, answer: { status: "found", resource } },
  { target: "static-site-host.site", action: "update", input: { id, changes: { domain } }, answer: { status: "ready", resource } },
  { target: "domain-host.zone", action: "get", input: { id: "jive.sh" }, answer: { status: "missing" } },
  { target: "domain-host.record-set", action: "get", input: { id: recordId }, answer: { status: "missing" } },
  { target: "domain-host.record-set", action: "create", input: { spec }, answer: ready },
  { target: "domain-host.record-set", action: "update", input: { id: recordId, changes: { values } }, answer: ready },
  { target: "static-site-host.site", action: "stage-preview-files", input: upload, answer: staged },
  {
    target: "static-site-host.site",
    action: "publish-preview",
    input: { id, ...preview },
    answer: { status: "published", revision: "p1", url: "https://pr-42.jive-sh-docs.pages.dev/" },
  },
  { target: "static-site-host.site", action: "preview-publication", input: { id, revision: "p1" }, answer: served },
];

type Hosts = AppCloudflarePagesModules.StaticSiteHost | AppCloudflarePagesModules.DomainHost;

function* exerciseHosts(): EffectGen<void, string, Hosts> {
  const sites = yield* appCloudflarePagesModules.StaticSiteHost;
  const dns = yield* appCloudflarePagesModules.DomainHost;
  const { maybeHead } = yield* sites.publishedFiles(site);
  yield* sites.stageFiles(site, [{ path, bytes }]);
  const revision = yield* sites.publish(site, { files, message: "Publish", maybeExpectedHead: maybeHead });
  yield* sites.publication(site, revision);
  yield* sites.get(site);
  yield* sites.setDomain(site, domain);
  yield* dns.getZone(site.organization, "jive.sh");
  yield* dns.getRecordSet(site.organization, recordId);
  yield* dns.createRecordSet(site.organization, spec);
  yield* dns.updateRecordSet(site.organization, { id: recordId, values });
  yield* sites.stagePreviewFiles(site, [{ path, bytes }]);
  const published = yield* sites.publishPreview(site, preview);
  yield* sites.previewPublication(site, published.revision);
}

describe("JiveCliImpl", () => {
  test.each([
    { command: "/usr/local/bin/jive", maybeJive: Option.some("/usr/local/bin/jive"), prefix: [] },
    { command: "bun", maybeJive: Option.none(), prefix: ["x", "@jive-sh/jive"] },
  ])("passes exact production, DNS and preview arguments and JSON through $command", async ({ command, maybeJive, prefix }) => {
    const spawned: Array<SpawnProcessInput> = [];
    const inputs: Array<unknown> = [];
    const platform = OSPlatformImpl.mockLayer({
      *findExecutable(): EffectGen<Option.Option<string>> {
        return maybeJive;
      },
      *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
        spawned.push(input);
        if (input.args.includes("--version")) return { exitCode: 0, stdout: "0.42.1\n", stderr: "" };
        const { answer } = Option.getOrThrow(Arr.get(calls, inputs.length));
        const source = Option.getOrThrow(Arr.last(input.args));
        inputs.push(decodeJson(readFileSync(source.slice(1), "utf8")));
        return { exitCode: 0, stdout: JSON.stringify(answer), stderr: "" };
      },
    });
    const layer = pipe(
      Layer.merge(StaticSiteHostImpl.Layer, DomainHostImpl.Layer),
      Layer.provide(JiveCliImpl.Layer),
      Layer.provide(platform),
      Layer.provide(BunFileSystem.layer),
    );
    await Effect.runPromise(pipe(effunct(exerciseHosts)(), Effect.provide(layer)));

    const maybeTimeoutMs = Option.some(JIVE_CLI_TIMEOUT_MS);
    const inputFile = expect.stringMatching(/^@.+[/\\]input\.json$/);
    expect(spawned.map(({ command, args, maybeTimeoutMs }) => ({ command, args, maybeTimeoutMs }))).toEqual([
      ...(Option.isNone(maybeJive) ? [{ command, args: [...prefix, "--version"], maybeTimeoutMs }] : []),
      ...calls.map(({ target, action }) => ({ command, args: [...prefix, "org", "jive-sh", "on", target, action, "--input", inputFile], maybeTimeoutMs })),
    ]);
    expect(inputs).toEqual(calls.map(({ input }) => input));
  });
});
