import { afterAll, beforeEach, describe, expect, test as buntest } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { OSPlatformImpl, SPAWN_PROCESS_DEFAULTS, type SpawnProcessInput } from "jive-abstract-library";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AppCloudflarePagesConfig } from "../../public/manifest";
import { AppCloudflarePagesModules, appCloudflarePagesModules } from "../index";
import { SiteImpl } from "./impl";
import type { ISite } from "./interface";

/**
 * SiteImpl on a real folder on disk: verifies `bun run build` invocation, `dist/index.html` requirement, clean file
 * listing (rejecting symlinks and `.git` metadata), and git blob SHA-1 computation.
 */

function test(name: string, body: () => EffectGen<void, unknown, never>) {
  buntest(name, async () => {
    await Effect.runPromise(effunct(body)());
  });
}

const packageRoot = resolve(import.meta.dir, "../../../../node_modules/.cache/cloudflare-site-files-test");
const outputDir = join(packageRoot, "dist");
const config: AppCloudflarePagesConfig = {
  domain: Option.some("docs.jive.sh"),
  previews: true,
};

const SITE: Record<string, string> = {
  "index.html": "<!doctype html><title>Docs</title>",
  "_astro/page.B1x9.js": "console.log('page')",
  "guides/start/index.html": "<h1>Start</h1>",
};

beforeEach(async () => {
  rmSync(packageRoot, { recursive: true, force: true });
  await Promise.all(Object.entries(SITE).map(([path, text]) => Bun.write(join(outputDir, path), text)));
});
afterAll(() => rmSync(packageRoot, { recursive: true, force: true }));

const run = <A>(body: (site: ISite) => EffectGen<A, string>) => {
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return packageRoot;
    },
  });
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<A, string, AppCloudflarePagesModules.Site> {
        return yield* body(yield* appCloudflarePagesModules.Site);
      })(),
    ),
    Effect.provide(pipe(SiteImpl.Layer, Layer.provide(osPlatform), Layer.provide(BunFileSystem.layer))),
  );
};

function build(exitCode: number) {
  const spawned: Array<SpawnProcessInput> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return packageRoot;
    },
    *spawnProcess(process: SpawnProcessInput) {
      yield* Effect.sync(() => spawned.push(process));
      return { exitCode, stdout: "", stderr: "" };
    },
  });
  return pipe(
    Effect.result(
      effunct(function* (): EffectGen<void, string, AppCloudflarePagesModules.Site> {
        yield* (yield* appCloudflarePagesModules.Site).build(config);
      })(),
    ),
    Effect.provide(pipe(SiteImpl.Layer, Layer.provide(osPlatform), Layer.provide(BunFileSystem.layer))),
    Effect.map((result) => ({ result, spawned })),
  );
}

describe("build", () => {
  test("runs bun run build and succeeds when dist/index.html exists", function* () {
    const { result, spawned } = yield* build(0);
    expect(result._tag).toBe("Success");
    expect(spawned).toEqual([
      {
        ...SPAWN_PROCESS_DEFAULTS,
        command: "bun",
        args: ["run", "build"],
        stdout: "inherit",
        stderr: "inherit",
      },
    ]);
  });

  test("fails when the build script exits non-zero", function* () {
    const { result } = yield* build(3);
    expect(result).toEqual(expect.objectContaining({ _tag: "Failure", failure: "bun run build exited with code 3" }));
  });

  test("fails, naming dist/index.html, when the build script wrote no index.html", function* () {
    rmSync(join(outputDir, "index.html"));
    const { result } = yield* build(0);
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringContaining(
          'bun run build wrote no dist/index.html, which Cloudflare Pages serves at the site\'s root; ensure the "build" script writes its output into "dist/"',
        ),
      }),
    );
  });
});

describe("check and files", () => {
  test("passes a clean built site and lists every regular file in sorted POSIX order", function* () {
    expect((yield* run((site) => site.check()))._tag).toBe("Success");
    expect(yield* run((site) => site.files())).toEqual(expect.objectContaining({ _tag: "Success", success: Object.keys(SITE).sort() }));
  });

  test("fails check when dist/index.html is missing", function* () {
    rmSync(join(outputDir, "index.html"));
    expect(yield* run((site) => site.check())).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining("dist/index.html is missing") }),
    );
  });

  test("refuses a symbolic link inside dist/", function* () {
    symlinkSync("/etc/hostname", join(outputDir, "guides", "leak.txt"));
    expect(yield* run((site) => site.check())).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "dist/guides/leak.txt is a SymbolicLink, not a file; the site may hold only files and folders",
      }),
    );
  });

  test("refuses a .git directory inside dist/", function* () {
    mkdirSync(join(outputDir, ".git"), { recursive: true });
    writeFileSync(join(outputDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(yield* run((site) => site.check())).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: "dist/.git is a .git entry; the built site may not contain Git metadata",
      }),
    );
  });
});

describe("blobs and contents", () => {
  test("computes git blob SHA-1 and byte length for each file", function* () {
    writeFileSync(join(outputDir, "logo.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]));
    const result = yield* run((site) => site.blobs());
    if (result._tag !== "Success") throw new Error(JSON.stringify(result));
    for (const { path, sha, size } of result.success) {
      const hashed = Bun.spawnSync(["git", "hash-object", "--no-filters", join(outputDir, path)], { stdout: "pipe" });
      expect({ path, sha, size }).toEqual({ path, sha: hashed.stdout.toString().trim(), size: readFileSync(join(outputDir, path)).byteLength });
    }
  });
});
