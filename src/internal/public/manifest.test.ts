import { describe, expect, test } from "bun:test";
import { Option, Schema, Struct } from "effect";
import { renderPackageJsonSchema } from "../common/package-schema";
import { AppCloudflarePagesSchema, PackageJsonSchema, crossFieldErrors, previewsEnabled, resolvedSiteDeployTarget, siteDeployTarget } from "./manifest";

function legacyManifestWith(overrides: { readonly cicd: object; readonly site: object }) {
  return {
    $schema: "./package.schema.json",
    name: "@jive-sh/docs",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      ...Object.fromEntries(
        ["get-config", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [
          `jive:cicd:${hook}`,
          `jive-app-cloudflare-pages cicd ${hook.replace(":", "-")}`,
        ]),
      ),
      build: "astro build",
    },
    jive: {
      cicd: {
        deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: true, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
        requiredSecrets: [],
        ...overrides.cicd,
      },
      "app-cloudflare-pages": { buildScript: "build", outputDir: "dist", domain: "docs.jive.sh", previews: true, ...overrides.site },
    },
  };
}

function planManifestWith(site: object = {}) {
  return {
    $schema: "./package.schema.json",
    name: "@jive-sh/docs",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      ...Object.fromEntries(
        ["build:plan", "build", "audit", "deploy:plan", "upload-artifacts", "deploy"].map((hook) => [
          `jive:cicd:${hook}`,
          `jive-app-cloudflare-pages cicd ${hook.replace(":", "-")}`,
        ]),
      ),
      build: "astro build",
    },
    jive: {
      "app-cloudflare-pages": { buildScript: "build", outputDir: "dist", domain: "docs.jive.sh", previews: true, ...site },
    },
  };
}

const decode = Schema.decodeUnknownSync(PackageJsonSchema);
const manifest = legacyManifestWith({ cicd: {}, site: {} });
const withCicd = (cicd: object) => legacyManifestWith({ cicd, site: {} });
const withSite = (site: object) => legacyManifestWith({ cicd: {}, site });
const deploy = (branches: object, previews = true) => ({ deploy: { verb: "Deploy to", branches, previews, sequentially: true } });

describe("schema", () => {
  test("decodes a valid migrated plan-mode manifest without jive.cicd", () => {
    const decoded = decode(planManifestWith());
    expect(decoded.jive.cicd).toEqual(Option.none());
    expect(decoded.jive["app-cloudflare-pages"]).toEqual({
      buildScript: "build",
      outputDir: "dist",
      domain: Option.some("docs.jive.sh"),
      previews: true,
    });
    expect(crossFieldErrors(decoded)).toEqual([]);
    expect(resolvedSiteDeployTarget(decoded.jive.cicd)).toEqual(Option.some({ branch: "main", environment: "Production" }));
    expect(previewsEnabled({ config: decoded.jive["app-cloudflare-pages"], maybeCicd: decoded.jive.cicd })).toBe(true);
  });

  test("rejects a manifest that omits both jive:cicd:build:plan and jive.cicd", () => {
    const raw = legacyManifestWith({ cicd: {}, site: {} });
    expect(() => decode({ ...raw, jive: { "app-cloudflare-pages": raw.jive["app-cloudflare-pages"] } })).toThrow(
      'jive.cicd is required when scripts does not define "jive:cicd:build:plan"',
    );
  });

  test("decodes a valid legacy manifest, the domain as an Option", () => {
    const decoded = decode(manifest);
    expect(decoded.jive["app-cloudflare-pages"]).toEqual({
      buildScript: "build",
      outputDir: "dist",
      domain: Option.some("docs.jive.sh"),
      previews: true,
    });
    const withoutDomain = Schema.decodeUnknownSync(Schema.fromJsonString(AppCloudflarePagesSchema))(
      '{"buildScript":"build","outputDir":"dist","domain":null,"previews":false}',
    );
    expect(withoutDomain).toEqual({ buildScript: "build", outputDir: "dist", domain: Option.none(), previews: false });
  });

  test.each([{ domain: "https://docs.jive.sh" }, { domain: "Docs.Jive.sh" }, { domain: "docs.jive.sh/" }, { domain: "localhost" }])(
    "rejects the domain $domain, which is not a bare lowercase hostname",
    ({ domain }) => {
      expect(() => decode(planManifestWith({ domain }))).toThrow();
    },
  );

  test.each([
    { outputDir: "/var/www", reason: "must be relative to the package" },
    { outputDir: ".", reason: "is the package itself" },
    { outputDir: "./", reason: "is the package itself" },
    { outputDir: "../site", reason: "must stay inside the package" },
  ])("rejects the outputDir $outputDir", ({ outputDir, reason }) => {
    expect(() => decode(planManifestWith({ outputDir }))).toThrow(reason);
  });

  test("the JSON Schema describes domain, previews, and requires all app-cloudflare-pages fields", () => {
    const rendered = renderPackageJsonSchema(PackageJsonSchema);
    expect(rendered).toContain("The site's custom production domain");
    expect(rendered).toContain('"type": "null"');
    expect(rendered).toContain('"previews"');
    const SchemaInspector = Schema.Struct({
      $schema: Schema.String,
      properties: Schema.Struct({
        jive: Schema.Struct({
          required: Schema.Array(Schema.String),
          properties: Schema.Struct({
            "app-cloudflare-pages": Schema.Struct({
              required: Schema.Array(Schema.String),
              properties: Schema.Struct({
                buildScript: Schema.Struct({ type: Schema.String }),
                outputDir: Schema.Struct({ type: Schema.String }),
                domain: Schema.Struct({ description: Schema.String }),
                previews: Schema.Struct({ type: Schema.String, description: Schema.String }),
              }),
            }),
          }),
        }),
      }),
    });
    const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(SchemaInspector))(rendered);
    expect(parsed.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(parsed.properties.jive.required).toEqual(["app-cloudflare-pages"]);
    expect(parsed.properties.jive.properties["app-cloudflare-pages"].required).toEqual(["buildScript", "outputDir", "domain", "previews"]);
    expect(parsed.properties.jive.properties["app-cloudflare-pages"].properties.previews.type).toBe("boolean");
  });
});

describe("crossFieldErrors", () => {
  test("passes a valid legacy manifest", () => {
    expect(crossFieldErrors(decode(manifest))).toEqual([]);
  });

  test("passes a legacy manifest that leaves out requiredSecrets", () => {
    const { scripts, jive } = decode(manifest);
    expect(
      crossFieldErrors({
        scripts,
        jive: { ...jive, cicd: Option.map(jive.cicd, (cicd) => Struct.omit(cicd, ["requiredSecrets"])) },
      }),
    ).toEqual([]);
  });

  test.each([
    { case: "two environments", cicd: deploy({ main: ["Staging", "Production"] }), error: 'it deploys "Staging" from "main", "Production" from "main"' },
    { case: "two branches", cicd: deploy({ main: ["Production"], release: ["Production"] }), error: "at most one production environment from one branch" },
    {
      case: "mismatched previews flags",
      cicd: deploy({ main: ["Production"] }, false),
      error: "cicd.deploy.previews (false) disagrees with jive.app-cloudflare-pages.previews (true)",
    },
  ])("refuses $case", ({ cicd, error }) => {
    expect(crossFieldErrors(decode(withCicd(cicd)))).toEqual([expect.stringContaining(error)]);
  });

  test("refuses a buildScript that is missing or is a hook in both plan and legacy manifests", () => {
    expect(crossFieldErrors(decode(withSite({ buildScript: "compile" })))).toEqual([
      expect.stringContaining('"compile", which is not a script in package.json'),
    ]);
    expect(crossFieldErrors(decode(withSite({ buildScript: "jive:cicd:build" })))).toEqual([expect.stringContaining("a hook script")]);
    expect(crossFieldErrors(decode(planManifestWith({ buildScript: "compile" })))).toEqual([
      expect.stringContaining('"compile", which is not a script in package.json'),
    ]);
    expect(crossFieldErrors(decode(planManifestWith({ buildScript: "jive:cicd:build:plan" })))).toEqual([expect.stringContaining("a hook script")]);
  });

  test("allows a legacy package that never deploys production", () => {
    const decoded = decode(withCicd(deploy({})));
    expect(crossFieldErrors(decoded)).toEqual([]);
    const cicd = Option.getOrThrow(decoded.jive.cicd);
    expect(siteDeployTarget(cicd)).toEqual(Option.none());
    expect(resolvedSiteDeployTarget(decoded.jive.cicd)).toEqual(Option.none());
  });
});
