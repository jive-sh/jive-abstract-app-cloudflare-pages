import { Effect, FileSystem, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { join, posix } from "node:path";
import { SITE_INDEX_FILE } from "../../common/constants";
import { gitBlobSha } from "../../common/git-blob";
import { ABSTRACT_KEY, type AppCloudflarePagesConfig } from "../../public/manifest";
import { appCloudflarePagesModules } from "../index";
import type { BuiltFile, ISite } from "./interface";

export class SiteImpl extends implementing(appCloudflarePagesModules.Site).uses(OSPlatform, FileSystem.FileSystem) implements ISite {
  *build(config: AppCloudflarePagesConfig): EffectGen<void, string> {
    yield* Effect.log(`Building the site: bun run ${config.buildScript}`);
    const { exitCode } = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["run", config.buildScript],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (exitCode !== 0) return yield* Effect.fail(`bun run ${config.buildScript} exited with code ${exitCode}`);

    const index = join(config.outputDir, SITE_INDEX_FILE);
    if (!(yield* this.exists(index))) {
      return yield* Effect.fail(
        `bun run ${config.buildScript} wrote no ${index}, which Cloudflare Pages serves at the site's root; is jive.${ABSTRACT_KEY}.outputDir "${config.outputDir}" where it writes the site?`,
      );
    }
    yield* Effect.log(`Built the site into ${config.outputDir}${Option.isSome(config.domain) ? `, for ${config.domain.value}` : ""}`);
  }

  *check(config: AppCloudflarePagesConfig): EffectGen<void, string> {
    const index = join(config.outputDir, SITE_INDEX_FILE);
    if (!(yield* this.exists(index))) {
      return yield* Effect.fail(`${config.outputDir} is not a site ready to publish; run jive:cicd:build:\n  - ${index} is missing`);
    }
    // Verify the output tree contains only regular files and folders (no symlinks or .git metadata).
    yield* this.files(config);
  }

  *files(config: AppCloudflarePagesConfig): EffectGen<ReadonlyArray<string>, string> {
    const discovered = yield* this.siteFiles({
      root: config.outputDir,
      relative: "",
    });
    return [...discovered].sort();
  }

  *blobs(config: AppCloudflarePagesConfig): EffectGen<ReadonlyArray<BuiltFile>, string> {
    const built: Array<BuiltFile> = [];
    // One file in memory at a time: a site may be larger than is worth holding whole.
    for (const path of yield* this.files(config)) {
      const bytes = yield* this.contents(config, path);
      built.push({ path, sha: gitBlobSha(bytes), size: bytes.byteLength });
    }
    return built;
  }

  *contents(config: AppCloudflarePagesConfig, path: string): EffectGen<Uint8Array, string> {
    const file = join(config.outputDir, path);
    return yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFile(file),
      Effect.mapError((e) => `Cannot read ${file}: ${e.message}`),
    );
  }

  /** Every file under `root`/`relative`, as a path relative to `root` with "/" between folders. */
  private *siteFiles(input: { readonly root: string; readonly relative: string }): EffectGen<ReadonlyArray<string>, string> {
    const folder = join(input.root, input.relative);
    const entries = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readDirectoryEntries(folder),
      Effect.mapError((e) => `Cannot list ${folder}: ${e.message}`),
    );
    const files: Array<string> = [];
    for (const entry of entries) {
      const relative = posix.join(input.relative, entry.name);
      if (entry.name === ".git") {
        return yield* Effect.fail(`${join(input.root, relative)} is a .git entry; the built site may not contain Git metadata`);
      }
      if (entry.type === "File") files.push(relative);
      else if (entry.type === "Directory") files.push(...(yield* this.siteFiles({ root: input.root, relative })));
      else return yield* Effect.fail(`${join(input.root, relative)} is a ${entry.type}, not a file; the site may hold only files and folders`);
    }
    return files;
  }

  private *exists(path: string): EffectGen<boolean, string> {
    return yield* pipe(
      this.getDependency(FileSystem.FileSystem).exists(path),
      Effect.mapError((e) => `Cannot check for ${path}: ${e.message}`),
    );
  }
}
