import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

/** A site of a Jive organization's static site host: `owner/name`, the repository it is published from. */
export interface SiteAddress {
  readonly organization: string;
  readonly site: string;
}

/** A file of a site: its path from the site's root, and the opaque content hash the host names its bytes by. */
export interface SiteBlob {
  readonly path: string;
  readonly sha: string;
}

/** A built file's path and raw bytes to stage on the static site host ahead of publishing. */
export interface SiteFileContent {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Result of deploying an isolated pull-request preview revision. */
export interface SitePreview {
  readonly revision: string;
  readonly url: string;
}

/** Current state of a site on the organization's static site host. */
export interface SiteInfo {
  readonly id: string;
  readonly url: string;
  readonly maybeDomain: Option.Option<string>;
  readonly maybeRevision: Option.Option<string>;
}

/** How far the host is with a published or preview revision. */
export type SitePublication = { readonly status: "building" } | { readonly status: "served" } | { readonly status: "failed"; readonly reason: string };

/**
 * The organization's `static-site-host.site` resource, through its connector (`jive-resource-provider-static-site-host`).
 * A site the host has no record of fails, naming the organization deploy that sets it up.
 */
export interface IStaticSiteHost {
  /** Reads the site's current metadata, including any attached custom domain. Requires `publish`. */
  get(site: SiteAddress): EffectGen<SiteInfo, string>;
  /** Attaches or updates the site's custom production domain on the host. Requires `administer`. */
  setDomain(site: SiteAddress, domain: string): EffectGen<SiteInfo, string>;
  /** The revision the site serves in production now and its files; none before the first publish. Requires `publish`. */
  publishedFiles(site: SiteAddress): EffectGen<{ readonly maybeHead: Option.Option<string>; readonly files: ReadonlyArray<SiteBlob> }, string>;
  /** Gives the host these files' contents ahead of `publish`, answering each staged file's host-assigned blob hash. Requires `publish`. */
  stageFiles(site: SiteAddress, files: ReadonlyArray<SiteFileContent>): EffectGen<ReadonlyArray<SiteBlob>, string>;
  /**
   * Makes the production site serve exactly `files`, only while it still serves `maybeExpectedHead` (none: nothing yet),
   * and answers the revision that serves them. Requires `publish`.
   */
  publish(
    site: SiteAddress,
    input: { readonly files: ReadonlyArray<SiteBlob>; readonly message: string; readonly maybeExpectedHead: Option.Option<string> },
  ): EffectGen<string, string>;
  /** Whether the host serves production `revision` yet. Requires `publish`. */
  publication(site: SiteAddress, revision: string): EffectGen<SitePublication, string>;
  /** Gives the host these files' contents ahead of `publishPreview`, answering each staged file's host-assigned blob hash. Requires `preview`. */
  stagePreviewFiles(site: SiteAddress, files: ReadonlyArray<SiteFileContent>): EffectGen<ReadonlyArray<SiteBlob>, string>;
  /**
   * Publishes `files` as an isolated preview deployment for `branch` (never touching production), answering the
   * preview's revision and isolated preview origin URL (e.g. `https://<preview>.<project>.pages.dev/`). Requires `preview`.
   */
  publishPreview(
    site: SiteAddress,
    input: { readonly branch: string; readonly files: ReadonlyArray<SiteBlob>; readonly message: string },
  ): EffectGen<SitePreview, string>;
  /** Whether the host serves preview `revision` yet. Requires `preview`. */
  previewPublication(site: SiteAddress, revision: string): EffectGen<SitePublication, string>;
}
