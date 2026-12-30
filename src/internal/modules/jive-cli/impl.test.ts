import { describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, type ProcessResult, type SpawnProcessInput } from "jive-abstract-library";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { JIVE_CLI_PACKAGE, JIVE_CLI_TIMEOUT_MS, JiveCliImpl } from "./impl";
import type { OrganizationAction } from "./interface";

const action: OrganizationAction = { organization: "jive-sh", resource: "static-site-host.site", action: "publishedFiles", input: { id: "jive-sh/docs" } };

const run = (layer: Layer.Layer<AppCloudflarePagesModules.JiveCli>, asked: OrganizationAction = action) =>
  Effect.runPromise(
    pipe(
      Effect.result(
        effunct(function* (): EffectGen<unknown, string, AppCloudflarePagesModules.JiveCli> {
          return yield* (yield* appCloudflarePagesModules.JiveCli).on(asked);
        })(),
      ),
      Effect.provide(layer),
    ),
  );

const platform = (maybeJive: Option.Option<string>, answer: (input: SpawnProcessInput) => ProcessResult) => {
  const spawned: Array<SpawnProcessInput> = [];
  const layer = pipe(
    JiveCliImpl.Layer,
    Layer.provide(
      OSPlatformImpl.mockLayer({
        *findExecutable(): EffectGen<Option.Option<string>> {
          return maybeJive;
        },
        *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
          spawned.push(input);
          return answer(input);
        },
      }),
    ),
    Layer.provide(BunFileSystem.layer),
  );
  return { layer, spawned };
};

const VERSION: ProcessResult = { exitCode: 0, stdout: "0.42.1\n", stderr: "" };
const withoutJive = (answer: ProcessResult) => platform(Option.none(), (input) => (input.args.includes("--version") ? VERSION : answer));

describe("JiveCliImpl", () => {
  test("installs @jive-sh/jive once via bun x when jive is absent from PATH", async () => {
    const { layer, spawned } = withoutJive({ exitCode: 0, stdout: '{"status":"served"}\n', stderr: "" });
    const twice = Effect.runPromise(
      pipe(
        effunct(function* (): EffectGen<ReadonlyArray<unknown>, string, AppCloudflarePagesModules.JiveCli> {
          const jive = yield* appCloudflarePagesModules.JiveCli;
          return [
            yield* jive.on({ ...action, action: "stageFiles", input: {} }),
            yield* jive.on({ ...action, action: "publication", input: { revision: "r" } }),
          ];
        })(),
        Effect.provide(layer),
      ),
    );
    expect(await twice).toEqual([{ status: "served" }, { status: "served" }]);
    expect(spawned.map(({ command, args, maybeTimeoutMs }) => ({ command, args: args.slice(0, 8), maybeTimeoutMs }))).toEqual([
      { command: "bun", args: ["x", JIVE_CLI_PACKAGE, "--version"], maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS) },
      {
        command: "bun",
        args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "static-site-host.site", "stageFiles", "--input"],
        maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
      },
      {
        command: "bun",
        args: ["x", JIVE_CLI_PACKAGE, "org", "jive-sh", "on", "static-site-host.site", "publication", "--input"],
        maybeTimeoutMs: Option.some(JIVE_CLI_TIMEOUT_MS),
      },
    ]);
  });

  test("runs directly against jive on PATH when present", async () => {
    const { layer, spawned } = platform(Option.some("/usr/local/bin/jive"), () => ({ exitCode: 0, stdout: '{"files":[]}', stderr: "" }));
    expect(await run(layer)).toEqual(Result.succeed({ files: [] }));
    expect(spawned.map(({ command, args }) => ({ command, args: args.slice(0, 6) }))).toEqual([
      { command: "/usr/local/bin/jive", args: ["org", "jive-sh", "on", "static-site-host.site", "publishedFiles", "--input"] },
    ]);
  });
});
