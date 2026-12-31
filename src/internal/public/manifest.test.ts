import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Option, Record, Schema, Struct, pipe, type FileSystem } from "effect";
import { BuildPlan, PACKAGE_SCHEMA_FILE, PACKAGE_SCHEMA_REF, auditPackageManifest, buildPackageManifest, renderPackageSchema } from "jive-abstract-library";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { siteAuditPhase } from "../commands/cicd/audit";
import { computeBuildPlan } from "../commands/cicd/build-plan";
import { validateAppCloudflarePagesManifestIn } from "../modules/package/impl";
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
      "app-cloudflare-pages": { domain: "docs.jive.sh", previews: true, ...overrides.site },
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
      "app-cloudflare-pages": { domain: "docs.jive.sh", previews: true, ...site },
    },
  };
}

const decode = Schema.decodeUnknownSync(PackageJsonSchema);
const manifest = legacyManifestWith({ cicd: {}, site: {} });
const withCicd = (cicd: object) => legacyManifestWith({ cicd, site: {} });
const deploy = (branches: object, previews = true) => ({ deploy: { verb: "Deploy to", branches, previews, sequentially: true } });

describe("schema", () => {
  test("decodes a valid migrated plan-mode manifest without jive.cicd", () => {
    const decoded = decode(planManifestWith());
    expect(decoded.jive.cicd).toEqual(Option.none());
    expect(decoded.jive["app-cloudflare-pages"]).toEqual({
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
      domain: Option.some("docs.jive.sh"),
      previews: true,
    });
    const withoutDomain = Schema.decodeUnknownSync(Schema.fromJsonString(AppCloudflarePagesSchema))('{"domain":null,"previews":false}');
    expect(withoutDomain).toEqual({ domain: Option.none(), previews: false });
  });

  test.each([{ domain: "https://docs.jive.sh" }, { domain: "Docs.Jive.sh" }, { domain: "docs.jive.sh/" }, { domain: "localhost" }])(
    "rejects the domain $domain, which is not a bare lowercase hostname",
    ({ domain }) => {
      expect(() => decode(planManifestWith({ domain }))).toThrow();
    },
  );

  test("the JSON Schema requires only domain and previews and restricts propertyNames to allowed keys", () => {
    const rendered = renderPackageSchema(PackageJsonSchema);
    expect(rendered).toContain("The site's custom production domain");
    expect(rendered).toContain('"type": "null"');
    expect(rendered).toContain('"previews"');
    expect(rendered).not.toContain('"buildScript"');
    expect(rendered).not.toContain('"outputDir"');
    const SchemaInspector = Schema.Struct({
      $schema: Schema.String,
      properties: Schema.Struct({
        jive: Schema.Struct({
          required: Schema.Array(Schema.String),
          propertyNames: Schema.Struct({ enum: Schema.Array(Schema.String) }),
          properties: Schema.Struct({
            "app-cloudflare-pages": Schema.Struct({
              required: Schema.Array(Schema.String),
              propertyNames: Schema.Struct({ enum: Schema.Array(Schema.String) }),
              properties: Schema.Struct({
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
    expect(parsed.properties.jive.propertyNames).toEqual({ enum: ["cicd", "app-cloudflare-pages"] });
    expect(parsed.properties.jive.properties["app-cloudflare-pages"].required).toEqual(["domain", "previews"]);
    expect(parsed.properties.jive.properties["app-cloudflare-pages"].propertyNames).toEqual({ enum: ["domain", "previews"] });
    expect(parsed.properties.jive.properties["app-cloudflare-pages"].properties.previews.type).toBe("boolean");
  });

  test("rejects missing or mismatched $schema", () => {
    const raw = planManifestWith();
    expect(() => decode({ ...raw, $schema: "./other.schema.json" })).toThrow();
    expect(() => decode(Record.remove(raw, "$schema"))).toThrow();
  });
});

describe("buildPackageManifest, auditPackageManifest, computeBuildPlan, and siteAuditPhase", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cloudflare-pages-manifest-")));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  const runFs = <A>(effect: Effect.Effect<A, string, FileSystem.FileSystem>) =>
    Effect.runPromise(Effect.result(pipe(effect, Effect.provide(BunFileSystem.layer))));

  test("computeBuildPlan emits a valid single-target base BuildPlan with strict excess-property validation", () => {
    const plan = computeBuildPlan();
    const encoded = Schema.encodeUnknownSync(BuildPlan, { onExcessProperty: "error" })(plan);
    expect(encoded).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
    expect(Schema.decodeUnknownSync(BuildPlan, { onExcessProperty: "error" })(encoded)).toEqual(plan);
  });

  test("siteAuditPhase declares the cloudflare-pages-site audit phase with Always trigger", () => {
    expect(siteAuditPhase.id).toBe("cloudflare-pages-site");
    expect(siteAuditPhase.timingStep).toBe("audit:site");
    expect(siteAuditPhase.trigger._tag).toBe("Always");
  });

  test("buildPackageManifest generates package.schema.json and auditPackageManifest validates strict keys and cross-field rules", async () => {
    const dir = mkdtempSync(join(scratch, "site-"));
    const packageJsonPath = join(dir, "package.json");
    const schemaPath = join(dir, PACKAGE_SCHEMA_FILE);
    const validRaw = planManifestWith();
    writeFileSync(packageJsonPath, `${JSON.stringify(validRaw, JSON.parse("null"), 2)}\n`);
    const manifestInput = { rootDir: dir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() };
    const validate = validateAppCloudflarePagesManifestIn(dir);

    const built = await runFs(buildPackageManifest(manifestInput, validate));
    expect(built._tag).toBe("Success");
    expect(readFileSync(schemaPath, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    const passed = await runFs(auditPackageManifest(manifestInput, validate));
    expect(passed._tag).toBe("Success");

    rmSync(schemaPath);
    const missing = await runFs(auditPackageManifest(manifestInput, validate));
    expect(missing._tag).toBe("Failure");
    if (missing._tag === "Failure") expect(missing.failure).toContain(`${PACKAGE_SCHEMA_FILE} is missing`);

    writeFileSync(schemaPath, "{}\n");
    const stale = await runFs(auditPackageManifest(manifestInput, validate));
    expect(stale._tag).toBe("Failure");
    if (stale._tag === "Failure") expect(stale.failure).toContain(`${PACKAGE_SCHEMA_FILE} is out of date`);

    writeFileSync(schemaPath, renderPackageSchema(PackageJsonSchema));
    writeFileSync(packageJsonPath, `${JSON.stringify({ ...validRaw, $schema: "./other.schema.json" }, JSON.parse("null"), 2)}\n`);
    const wrongRef = await runFs(auditPackageManifest(manifestInput, validate));
    expect(wrongRef._tag).toBe("Failure");
    if (wrongRef._tag === "Failure") expect(wrongRef.failure).toContain(`must declare "$schema": "${PACKAGE_SCHEMA_REF}"`);

    for (const extra of [{ buildScript: "build" }, { outputDir: "dist" }, { unknownKey: true }]) {
      writeFileSync(packageJsonPath, `${JSON.stringify(planManifestWith(extra), JSON.parse("null"), 2)}\n`);
      const rejected = await runFs(auditPackageManifest(manifestInput, validate));
      expect(rejected._tag).toBe("Failure");
      if (rejected._tag === "Failure") expect(rejected.failure).toContain("package.json does not match the abstract's schema");
    }

    const withoutBuild = { ...validRaw, scripts: Record.remove(validRaw.scripts, "build") };
    writeFileSync(packageJsonPath, `${JSON.stringify(withoutBuild, JSON.parse("null"), 2)}\n`);
    const missingBuild = await runFs(auditPackageManifest(manifestInput, validate));
    expect(missingBuild._tag).toBe("Failure");
    if (missingBuild._tag === "Failure") expect(missingBuild.failure).toContain('package.json scripts must define "build"');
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

  test("refuses a manifest whose scripts omit build", () => {
    const raw = planManifestWith();
    const decoded = decode({ ...raw, scripts: Record.remove(raw.scripts, "build") });
    expect(crossFieldErrors(decoded)).toEqual([expect.stringContaining('package.json scripts must define "build"')]);
  });

  test("allows a legacy package that never deploys production", () => {
    const decoded = decode(withCicd(deploy({})));
    expect(crossFieldErrors(decoded)).toEqual([]);
    const cicd = Option.getOrThrow(decoded.jive.cicd);
    expect(siteDeployTarget(cicd)).toEqual(Option.none());
    expect(resolvedSiteDeployTarget(decoded.jive.cicd)).toEqual(Option.none());
  });
});
