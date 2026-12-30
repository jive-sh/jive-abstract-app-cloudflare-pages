import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import type { PipelineContext } from "jive-abstract-library";
import { cloudflarePagesPreviewUrl, cloudflarePagesProductionUrl, cloudflarePagesProjectName, previewBranchName } from "./site-url";

const baseContext: PipelineContext = {
  provider: "Github",
  repository: { owner: "Jive-sh", name: "docs" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};

describe("cloudflarePagesProjectName", () => {
  test("lowercases simple owner/name directly and appends a deterministic 8-hex SHA-256 suffix for dotted/underscored names", () => {
    expect(cloudflarePagesProjectName({ owner: "Jive-sh", name: "docs" })).toBe("jive-sh-docs");
    const dotted = cloudflarePagesProjectName({ owner: "Acme_Org", name: "my.site_v2" });
    expect(dotted).toMatch(/^acme-org-my-site-v2-[0-9a-f]{8}$/);
    // Must not collide with acme-org/my-site-v2
    expect(dotted).not.toBe(cloudflarePagesProjectName({ owner: "acme-org", name: "my-site-v2" }));
  });

  test("truncates long repository names to 58 characters without trailing hyphens", () => {
    const name = cloudflarePagesProjectName({ owner: "a".repeat(30), name: "b".repeat(40) });
    expect(name.length).toBeLessThanOrEqual(58);
    expect(name.endsWith("-")).toBe(false);
  });
});

describe("cloudflarePagesProductionUrl", () => {
  test("uses https://<domain>/ when a custom domain is set, else https://<project>.pages.dev/", () => {
    expect(cloudflarePagesProductionUrl({ repository: baseContext.repository, domain: Option.some("docs.jive.sh") })).toBe("https://docs.jive.sh/");
    expect(cloudflarePagesProductionUrl({ repository: baseContext.repository, domain: Option.none() })).toBe("https://jive-sh-docs.pages.dev/");
  });
});

describe("previewBranchName and cloudflarePagesPreviewUrl", () => {
  test("derives pr-<id> on PULL_REQUEST events", () => {
    const prContext: PipelineContext = {
      ...baseContext,
      sourceBranch: "feat/New_Hero/landing",
      event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
    };
    expect(previewBranchName(prContext)).toBe("pr-42");
    expect(cloudflarePagesPreviewUrl({ repository: prContext.repository, context: prContext })).toBe("https://pr-42.jive-sh-docs.pages.dev/");
  });

  test("sanitizes non-PR source branches into valid DNS preview aliases", () => {
    const branchContext: PipelineContext = {
      ...baseContext,
      sourceBranch: "Feature/Docs_Preview--v2",
      event: { type: "DIRECT_WORKFLOW_RUN" },
    };
    expect(previewBranchName(branchContext)).toBe("feature-docs-preview-v2");
    expect(cloudflarePagesPreviewUrl({ repository: branchContext.repository, context: branchContext })).toBe(
      "https://feature-docs-preview-v2.jive-sh-docs.pages.dev/",
    );
  });
});
