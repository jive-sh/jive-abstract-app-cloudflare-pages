import { Effect, FileSystem, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { OSPlatform, SPAWN_PROCESS_DEFAULTS } from "jive-abstract-library";
import { join, posix } from "node:path";
import { SITE_INDEX_FILE } from "../../common/constants";
import { gitBlobSha } from "../../common/git-blob";
import { SITE_BUILD_SCRIPT, SITE_OUTPUT_DIR, type AppCloudflarePagesConfig } from "../../public/manifest";
import { appCloudflarePagesModules } from "../index";
import type { BuiltFile, ISite } from "./interface";

export class SiteImpl extends implementing(appCloudflarePagesModules.Site).uses(OSPlatform, FileSystem.FileSystem) implements ISite {
  *build(config: AppCloudflarePagesConfig): EffectGen<void, string> {
    yield* Effect.log(`Building the site: bun run ${SITE_BUILD_SCRIPT}`);
    const { exitCode } = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["run", SITE_BUILD_SCRIPT],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (exitCode !== 0) return yield* Effect.fail(`bun run ${SITE_BUILD_SCRIPT} exited with code ${exitCode}`);

    const outputDir = yield* this.outputDir();
    const indexPath = join(outputDir, SITE_INDEX_FILE);
    const displayIndex = join(SITE_OUTPUT_DIR, SITE_INDEX_FILE);
    if (!(yield* this.exists(indexPath))) {
      return yield* Effect.fail(
        `bun run ${SITE_BUILD_SCRIPT} wrote no ${displayIndex}, which Cloudflare Pages serves at the site's root; ensure the "${SITE_BUILD_SCRIPT}" script writes its output into "${SITE_OUTPUT_DIR}/"`,
      );
    }
    yield* Effect.log(`Built the site into ${SITE_OUTPUT_DIR}${Option.isSome(config.domain) ? `, for ${config.domain.value}` : ""}`);
  }

  *check(): EffectGen<void, string> {
    const outputDir = yield* this.outputDir();
    const indexPath = join(outputDir, SITE_INDEX_FILE);
    const displayIndex = join(SITE_OUTPUT_DIR, SITE_INDEX_FILE);
    if (!(yield* this.exists(indexPath))) {
      return yield* Effect.fail(`${SITE_OUTPUT_DIR} is not a site ready to publish; run jive:cicd:build:\n  - ${displayIndex} is missing`);
    }
    // Verify the output tree contains only regular files and folders (no symlinks or .git metadata).
    yield* this.files();
  }

  *files(): EffectGen<ReadonlyArray<string>, string> {
    const outputDir = yield* this.outputDir();
    const discovered = yield* this.siteFiles({
      root: outputDir,
      relative: "",
    });
    return [...discovered].sort();
  }

  *blobs(): EffectGen<ReadonlyArray<BuiltFile>, string> {
    const built: Array<BuiltFile> = [];
    // One file in memory at a time: a site may be larger than is worth holding whole.
    for (const path of yield* this.files()) {
      const bytes = yield* this.contents(path);
      built.push({ path, sha: gitBlobSha(bytes), size: bytes.byteLength });
    }
    return built;
  }

  *contents(path: string): EffectGen<Uint8Array, string> {
    const outputDir = yield* this.outputDir();
    const file = join(outputDir, path);
    return yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFile(file),
      Effect.mapError((e) => `Cannot read ${join(SITE_OUTPUT_DIR, path)}: ${e.message}`),
    );
  }

  private *outputDir(): EffectGen<string, string> {
    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    return join(rootDir, SITE_OUTPUT_DIR);
  }

  /** Every file under `root`/`relative`, as a path relative to `root` with "/" between folders. */
  private *siteFiles(input: { readonly root: string; readonly relative: string }): EffectGen<ReadonlyArray<string>, string> {
    const folder = join(input.root, input.relative);
    const entries = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readDirectoryEntries(folder),
      Effect.mapError((e) => `Cannot list ${join(SITE_OUTPUT_DIR, input.relative)}: ${e.message}`),
    );
    const files: Array<string> = [];
    for (const entry of entries) {
      const relative = posix.join(input.relative, entry.name);
      if (entry.name === ".git") {
        return yield* Effect.fail(`${join(SITE_OUTPUT_DIR, relative)} is a .git entry; the built site may not contain Git metadata`);
      }
      if (entry.type === "File") files.push(relative);
      else if (entry.type === "Directory") files.push(...(yield* this.siteFiles({ root: input.root, relative })));
      else return yield* Effect.fail(`${join(SITE_OUTPUT_DIR, relative)} is a ${entry.type}, not a file; the site may hold only files and folders`);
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
