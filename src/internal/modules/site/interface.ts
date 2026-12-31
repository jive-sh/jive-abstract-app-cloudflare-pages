import type { EffectGen } from "effective-modules";
import type { AppCloudflarePagesConfig } from "../../public/manifest";

/** The built site in `dist/`: what Cloudflare Pages serves once deployed. */
export interface ISite {
  /** Runs `bun run build` and checks it wrote `dist/index.html`. */
  build(config: AppCloudflarePagesConfig): EffectGen<void, string>;
  /** Checks `dist/` holds a site the build finished (`dist/index.html` exists and only regular files/folders are present). */
  check(): EffectGen<void, string>;
  /**
   * Lists every file under `dist/` as sorted POSIX paths relative to `dist/`. Fails on symbolic links,
   * special files, or a `.git` entry inside `dist/` so only regular site files are uploaded.
   */
  files(): EffectGen<ReadonlyArray<string>, string>;
  /** Each file `files` lists, with the git blob SHA-1 of its bytes and its size, as a static site host names it. */
  blobs(): EffectGen<ReadonlyArray<BuiltFile>, string>;
  /** The bytes of one file of the site, by its path from `dist/`. */
  contents(path: string): EffectGen<Uint8Array, string>;
}

/** A file of the built site: its POSIX path from `dist/`, the git blob SHA-1 of its bytes, and how many bytes it has. */
export interface BuiltFile {
  readonly path: string;
  readonly sha: string;
  readonly size: number;
}
