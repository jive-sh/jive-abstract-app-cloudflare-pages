import { createHash } from "node:crypto";
import { Option } from "effect";
import type { PipelineContext } from "jive-abstract-library";

/** Cloudflare Pages project names are lowercase DNS labels up to 58 characters long. */
const DIRECT_PROJECT_NAME = /^[a-z0-9][a-z0-9-]{0,57}$/;
/** Cloudflare Pages preview branch alias subdomains are lowercase DNS labels truncated to 28 characters. */
const MAX_PREVIEW_ALIAS_LENGTH = 28;

function sanitizeDnsLabel(raw: string, maxLength: number, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Deterministic, collision-resistant Cloudflare Pages project slug (`^[a-z0-9][a-z0-9-]{0,57}$`) for a repository
 * (`<owner>/<name>` -> `<owner>-<name>` for simple names, or `<sanitized-prefix>-<sha256[:8]>` for dotted,
 * underscored, or >58-char names), matching `jive-connector-cloudflare`'s `projectNameFor` 1:1.
 */
export function cloudflarePagesProjectName(repository: PipelineContext["repository"]): string {
  const lowerOwner = repository.owner.toLowerCase();
  const lowerName = repository.name.toLowerCase();
  const direct = `${lowerOwner}-${lowerName}`;
  if (DIRECT_PROJECT_NAME.test(direct) && !direct.endsWith("-")) return direct;
  const sanitized = direct
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const prefix = (sanitized === "" ? "site" : sanitized).slice(0, 49).replace(/-+$/g, "");
  const suffix = createHash("sha256").update(`${lowerOwner}/${lowerName}`).digest("hex").slice(0, 8);
  return `${prefix === "" ? "site" : prefix}-${suffix}`;
}

/**
 * Deterministic isolated preview branch identifier for a pipeline run: `pr-<id>` on pull requests so every PR maps to
 * its own predictable, production-isolated preview alias without colliding with `main`.
 */
export function previewBranchName(context: PipelineContext): string {
  if (context.event.type === "PULL_REQUEST") {
    return sanitizeDnsLabel(`pr-${context.event.id}`, MAX_PREVIEW_ALIAS_LENGTH, "preview");
  }
  return sanitizeDnsLabel(context.sourceBranch, MAX_PREVIEW_ALIAS_LENGTH, "preview");
}

/** Where Cloudflare Pages serves the production site: its custom domain when configured, or `https://<project>.pages.dev/`. */
export function cloudflarePagesProductionUrl(input: { readonly repository: PipelineContext["repository"]; readonly domain: Option.Option<string> }): string {
  return Option.match(input.domain, {
    onNone: () => `https://${cloudflarePagesProjectName(input.repository)}.pages.dev/`,
    onSome: (domain) => `https://${domain}/`,
  });
}

/**
 * Where Cloudflare Pages serves an isolated pull-request preview deployment: `https://<alias>.<project>.pages.dev/`,
 * rooted at `/` on a separate origin from production.
 */
export function cloudflarePagesPreviewUrl(input: { readonly repository: PipelineContext["repository"]; readonly context: PipelineContext }): string {
  return `https://${previewBranchName(input.context)}.${cloudflarePagesProjectName(input.repository)}.pages.dev/`;
}
