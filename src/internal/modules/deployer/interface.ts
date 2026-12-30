import type { EffectGen } from "effective-modules";
import type { PipelineContext } from "jive-abstract-library";

export interface DeployInput {
  readonly environment: string;
  readonly context: PipelineContext;
}

export interface IDeployer {
  /**
   * Deploys the built site through the repository's Jive organization (`jive org <owner> on static-site-host.site`):
   * - For `Preview`: stages built files and deploys an isolated preview revision via `preview` (never reading or mutating
   *   production), waiting until Cloudflare Pages serves it and logging its isolated preview URL.
   * - For `Production`: reads `publishedFiles`, stages only changed blobs, publishes on the head it read via `publish`,
   *   and waits until Cloudflare Pages serves it.
   */
  deploy(input: DeployInput): EffectGen<void, string>;
}
