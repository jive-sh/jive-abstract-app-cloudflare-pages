import type { EffectGen } from "effective-modules";
import type { AppCloudflarePagesConfig } from "../../public/manifest";

/** The built site in `outputDir`: what Cloudflare Pages serves once deployed. */
export interface ISite {
  /** Runs the package's `buildScript` and checks it wrote `index.html` into `outputDir`. */
  build(config: AppCloudflarePagesConfig): EffectGen<void, string>;
  /** Checks `outputDir` holds a site the build finished (`index.html` exists and only regular files/folders are present). */
  check(config: AppCloudflarePagesConfig): EffectGen<void, string>;
  /**
   * Lists every file under `outputDir` as sorted POSIX paths relative to `outputDir`. Fails on symbolic links,
   * special files, or a `.git` entry inside `outputDir` so only regular site files are uploaded.
   */
  files(config: AppCloudflarePagesConfig): EffectGen<ReadonlyArray<string>, string>;
  /** Each file `files` lists, with the git blob SHA-1 of its bytes and its size, as a static site host names it. */
  blobs(config: AppCloudflarePagesConfig): EffectGen<ReadonlyArray<BuiltFile>, string>;
  /** The bytes of one file of the site, by its path from `outputDir`. */
  contents(config: AppCloudflarePagesConfig, path: string): EffectGen<Uint8Array, string>;
}

/** A file of the built site: its POSIX path from `outputDir`, the git blob SHA-1 of its bytes, and how many bytes it has. */
export interface BuiltFile {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
}
