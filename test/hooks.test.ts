import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Array as Arr, Option, Record, Schema, pipe } from "effect";
import { BuildPlan, DeployPlan, PACKAGE_SCHEMA_FILE, UnifiedDeployPlan, currentEnvironment, renderPackageSchema } from "jive-abstract-library";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { PackageJsonSchema } from "../src";
import { gitBlobSha } from "../src/internal/common/git-blob";
import { emptySite, fakeJiveOnPath, type FakeJiveOnPath } from "./fake-jive-on-path";

setDefaultTimeout(60_000);

const fixture = resolve(import.meta.dir, "fixture");
const dist = join(fixture, "dist");
const cli = resolve(import.meta.dir, "../src/entrypoints/jive-app-cloudflare-pages.ts");
const checkout = resolve(import.meta.dir, "..");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cloudflare-pages-hooks-")));
const created = join(scratch, "docs");

const mainContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "docs" },
  sourceBranch: "main",
  sourceCommitSha: "1a2b3c4d5e6f708192a3b4c5d6e7f80912345678",
  event: { type: "COMMIT" },
};

const prContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "docs" },
  sourceBranch: "feat/landing-rewrite",
  sourceCommitSha: "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

async function run(command: ReadonlyArray<string>, input: { readonly cwd: string; readonly env: Record<string, string> }) {
  const baseEnv = pipe(
    currentEnvironment(),
    Record.remove("JIVE_BUILD_TARGET"),
    Record.remove("JIVE_DELEGATED_AUDIT"),
    Record.remove("JIVE_AUDIT_FULL"),
    Record.remove("JIVE_AUDIT_BASE"),
  );
  const proc = Bun.spawn([...command], { cwd: input.cwd, env: { ...baseEnv, ...input.env }, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

const hook = (name: string, env: Record<string, string> = {}) => run(["bun", "run", name], { cwd: fixture, env });

afterAll(() => {
  rmSync(dist, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

describe("hooks", () => {
  test("build-plan prints a valid BuildPlan, and only that, on stdout", async () => {
    const { exitCode, stdout } = await hook("jive:cicd:build:plan");
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("build runs the build script, verifies index.html, and writes package.schema.json", async () => {
    rmSync(dist, { recursive: true, force: true });
    rmSync(join(fixture, PACKAGE_SCHEMA_FILE), { force: true });
    const { exitCode, stderr } = await hook("jive:cicd:build");
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(existsSync(join(dist, "index.html"))).toBe(true);
    expect(existsSync(join(dist, "CNAME"))).toBe(false);
    expect(existsSync(join(dist, ".nojekyll"))).toBe(false);
    expect(readFileSync(join(fixture, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
  });

  test("unified deploy-plan plans an isolated Preview deploy on PULL_REQUEST", async () => {
    const { exitCode, stdout } = await run(["env", "-u", "JIVE_DEPLOY_ENVIRONMENT", "bun", "run", "jive:cicd:deploy:plan"], {
      cwd: fixture,
      env: { JIVE_PIPELINE_CONTEXT: JSON.stringify(prContext) },
    });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({
      tasks: [
        {
          name: "Deploy to Preview",
          environment: "Preview",
          url: "https://pr-42.jive-sh-docs.pages.dev/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });
  });

  test.each([
    { name: "COMMIT on main", event: { type: "COMMIT" } },
    { name: "DIRECT_WORKFLOW_RUN on main", event: { type: "DIRECT_WORKFLOW_RUN" } },
  ])("unified deploy-plan plans a Production deploy on $name", async ({ event }) => {
    const { exitCode, stdout } = await run(["env", "-u", "JIVE_DEPLOY_ENVIRONMENT", "bun", "run", "jive:cicd:deploy:plan"], {
      cwd: fixture,
      env: { JIVE_PIPELINE_CONTEXT: JSON.stringify({ ...mainContext, event }) },
    });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({
      tasks: [
        {
          name: "Deploy to Production",
          environment: "Production",
          url: "https://jive-sh-docs.pages.dev/",
          runsOn: "ubuntu-latest",
          requiredSecrets: [],
        },
      ],
      ordering: "sequential",
    });
  });

  test("unified deploy-plan returns empty tasks on a non-main branch push", async () => {
    const { exitCode, stdout } = await run(["env", "-u", "JIVE_DEPLOY_ENVIRONMENT", "bun", "run", "jive:cicd:deploy:plan"], {
      cwd: fixture,
      env: { JIVE_PIPELINE_CONTEXT: JSON.stringify({ ...mainContext, sourceBranch: "feat/wip" }) },
    });
    expect(exitCode).toBe(0);
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(stdout);
    expect(plan).toEqual({ tasks: [], ordering: "sequential" });
  });

  test("legacy deploy-plan supports both Production and Preview when JIVE_DEPLOY_ENVIRONMENT is set", async () => {
    const prod = await hook("jive:cicd:deploy:plan", { JIVE_DEPLOY_ENVIRONMENT: "Production", JIVE_PIPELINE_CONTEXT: JSON.stringify(mainContext) });
    expect(prod.exitCode).toBe(0);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan))(prod.stdout)).toEqual({
      deploy: true,
      url: "https://jive-sh-docs.pages.dev/",
    });

    const preview = await hook("jive:cicd:deploy:plan", { JIVE_DEPLOY_ENVIRONMENT: "Preview", JIVE_PIPELINE_CONTEXT: JSON.stringify(prContext) });
    expect(preview.exitCode).toBe(0);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan))(preview.stdout)).toEqual({
      deploy: true,
      url: "https://pr-42.jive-sh-docs.pages.dev/",
    });
  });

  test("upload-artifacts does nothing and succeeds", async () => {
    expect((await hook("jive:cicd:upload-artifacts", { JIVE_PIPELINE_CONTEXT: JSON.stringify(mainContext) })).exitCode).toBe(0);
  });

  describe("deploy, through a fake jive on PATH", () => {
    const identity = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/request", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token" };
    let fake: FakeJiveOnPath;
    beforeEach(() => {
      fake = fakeJiveOnPath();
    });
    afterEach(() => fake.remove());

    const deploy = (environment: string, context: object) => {
      const maybeFirstJive = Option.fromNullOr(Bun.which("jive", { PATH: Option.getOrElse(Record.get(fake.env, "PATH"), () => "") }));
      if (!Option.contains(maybeFirstJive, join(fake.folder, "jive"))) throw new Error("a jive other than the fake is first on PATH");
      return hook("jive:cicd:deploy", {
        ...identity,
        JIVE_DEPLOY_ENVIRONMENT: environment,
        JIVE_PIPELINE_CONTEXT: JSON.stringify(context),
        ...fake.env,
      });
    };

    const builtBlobs = () =>
      readdirSync(dist, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dist, join(entry.parentPath, entry.name)))
        .sort()
        .map((path) => ({ path, sha: gitBlobSha(readFileSync(join(dist, path))) }));
    const actions = () => fake.read().calls.map(({ args }) => args.slice(0, 5).join(" "));

    test("PR Preview deploy calls stagePreviewFiles, publishPreview, and previewPublication without touching production", async () => {
      const { exitCode, stdout, stderr } = await deploy("Preview", prContext);
      expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
      const site = "org jive-sh on static-site-host.site";
      expect(actions()).toEqual([`${site} stagePreviewFiles`, `${site} publishPreview`, `${site} previewPublication`]);
      expect(fake.read().headSha).toEqual(Option.none());
      expect(fake.read().files).toEqual([]);
      expect(fake.read().previews).toEqual([
        expect.objectContaining({
          branch: "pr-42",
          url: "https://pr-42.jive-sh-docs.pages.dev/",
          files: builtBlobs(),
        }),
      ]);
      expect(stderr).toContain("https://pr-42.jive-sh-docs.pages.dev/");
      expect(stdout + stderr).not.toContain("request-token");
    });

    test("Production deploy publishes through publishedFiles, stageFiles, publish, and publication", async () => {
      const { exitCode, stdout, stderr } = await deploy("Production", mainContext);
      expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
      const site = "org jive-sh on static-site-host.site";
      expect(actions()).toEqual([`${site} publishedFiles`, `${site} stageFiles`, `${site} publish`, `${site} publication`]);
      expect(fake.read().files).toEqual(builtBlobs());
      expect(stdout + stderr).not.toContain("request-token");
    });

    test("Production deploy refuses a PULL_REQUEST event without calling jive", async () => {
      const { exitCode, stderr } = await deploy("Production", prContext);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("Refusing production deploy");
      expect(actions()).toEqual([]);
    });

    test("second Production deploy of the same site stages nothing and passes expectedHeadSha", async () => {
      expect((await deploy("Production", mainContext)).exitCode).toBe(0);
      const head = Option.getOrThrow(fake.read().headSha);
      fake.write({ ...fake.read(), calls: [] });
      expect((await deploy("Production", mainContext)).exitCode).toBe(0);
      expect(actions().map((action) => action.split(" ").slice(-1).join(""))).toEqual(["publishedFiles", "publish", "publication"]);
      expect(Option.getOrThrow(Arr.get(fake.read().calls, 1)).input).toMatchObject({ expectedHeadSha: head });
    });

    test("a refusal from the organization fails the deploy and stops immediately", async () => {
      fake.write({ ...emptySite, refusals: { stagePreviewFiles: 'Error: ci-job:99 has no grant of "preview" on the site "jive-sh/docs"' } });
      const { exitCode, stderr } = await deploy("Preview", prContext);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('has no grant of "preview"');
      expect(actions()).toEqual(["org jive-sh on static-site-host.site stagePreviewFiles"]);
    });

    test("Production deploy with custom domain reconciles Pages domain and DNS recordSet; Preview skips both; refusals/conflicts fail", async () => {
      const fixturePkgPath = join(fixture, "package.json");
      const originalPkg = readFileSync(fixturePkgPath, "utf8");
      const parsed: Record<string, unknown> = JSON.parse(originalPkg);
      const setFixtureDomain = (domain: string) =>
        writeFileSync(
          fixturePkgPath,
          `${JSON.stringify({ ...parsed, jive: { "app-cloudflare-pages": { domain, previews: true } } }, JSON.parse("null"), 2)}\n`,
        );
      setFixtureDomain("docs.jive.sh");
      try {
        // Preview deploy must NEVER touch static-site-host.site get/update or domain-host.
        const preview = await deploy("Preview", prContext);
        expect({ exitCode: preview.exitCode, stderr: preview.exitCode === 0 ? "" : preview.stderr }).toEqual({ exitCode: 0, stderr: "" });
        const site = "org jive-sh on static-site-host.site";
        expect(actions()).toEqual([`${site} stagePreviewFiles`, `${site} publishPreview`, `${site} previewPublication`]);

        // Production deploy with least-privilege zone + recordSet grants migrates CNAME from GitHub Pages -> Cloudflare Pages.
        const initialRecordSet = {
          id: "jive.sh/docs/cname",
          zone: "jive.sh",
          name: "docs",
          type: "CNAME",
          values: ["jive-sh.github.io"],
          ttlSeconds: Option.none(),
        };
        fake.write({
          ...emptySite,
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          recordSets: [initialRecordSet],
          refusals: { "domain-host.zone:get:docs.jive.sh": 'Error: repository:1444982662 has no grant of "read" on the zone "docs.jive.sh"' },
        });
        const firstProd = await deploy("Production", mainContext);
        expect({ exitCode: firstProd.exitCode, stderr: firstProd.exitCode === 0 ? "" : firstProd.stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(actions()).toEqual([
          `${site} publishedFiles`,
          `${site} stageFiles`,
          `${site} publish`,
          `${site} publication`,
          `${site} get`,
          `${site} update`,
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.recordSet get",
          "org jive-sh on domain-host.recordSet update",
        ]);
        expect(fake.read().domain).toEqual(Option.some("docs.jive.sh"));
        expect(fake.read().recordSets).toEqual([
          { id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"], ttlSeconds: Option.none() },
        ]);

        // Second Production deploy is idempotent: skips both static-site-host.site update and domain-host.recordSet writes.
        fake.write({ ...fake.read(), calls: [] });
        const secondProd = await deploy("Production", mainContext);
        expect({ exitCode: secondProd.exitCode, stderr: secondProd.exitCode === 0 ? "" : secondProd.stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(actions()).toEqual([
          `${site} publishedFiles`,
          `${site} publish`,
          `${site} publication`,
          `${site} get`,
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.recordSet get",
        ]);

        // Production deploy creates missing subdomain CNAME when absent.
        fake.write({
          ...emptySite,
          domain: Option.some("docs.jive.sh"),
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          recordSets: [],
        });
        const createdDocs = await deploy("Production", mainContext);
        expect({ exitCode: createdDocs.exitCode, stderr: createdDocs.exitCode === 0 ? "" : createdDocs.stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(actions()).toEqual([
          `${site} publishedFiles`,
          `${site} stageFiles`,
          `${site} publish`,
          `${site} publication`,
          `${site} get`,
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.recordSet get",
          "org jive-sh on domain-host.recordSet create",
        ]);
        expect(fake.read().recordSets).toEqual([
          { id: "jive.sh/docs/cname", zone: "jive.sh", name: "docs", type: "CNAME", values: ["jive-sh-docs.pages.dev"], ttlSeconds: Option.none() },
        ]);

        // Apex custom domain creates recordSet "jive.sh/@/cname" with relative name "@".
        setFixtureDomain("jive.sh");
        fake.write({
          ...emptySite,
          domain: Option.some("jive.sh"),
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          recordSets: [],
        });
        const createdApex = await deploy("Production", mainContext);
        expect({ exitCode: createdApex.exitCode, stderr: createdApex.exitCode === 0 ? "" : createdApex.stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(actions()).toEqual([
          `${site} publishedFiles`,
          `${site} stageFiles`,
          `${site} publish`,
          `${site} publication`,
          `${site} get`,
          "org jive-sh on domain-host.zone get",
          "org jive-sh on domain-host.recordSet get",
          "org jive-sh on domain-host.recordSet create",
        ]);
        expect(fake.read().recordSets).toEqual([
          { id: "jive.sh/@/cname", zone: "jive.sh", name: "@", type: "CNAME", values: ["jive-sh-docs.pages.dev"], ttlSeconds: Option.none() },
        ]);
        setFixtureDomain("docs.jive.sh");

        // Refusal on static-site-host.site update fails CI hard (exitCode 1).
        fake.write({
          ...emptySite,
          refusals: { "static-site-host.site:update": 'Error: repository:1444982662 has no grant of "administer" on the site "jive-sh/docs"' },
        });
        const refusedUpdate = await deploy("Production", mainContext);
        expect(refusedUpdate.exitCode).toBe(1);
        expect(refusedUpdate.stderr).toContain('requires the "administer" permission');

        // Refusal on domain-host.recordSet get fails CI hard (exitCode 1).
        fake.write({
          ...emptySite,
          domain: Option.some("docs.jive.sh"),
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          refusals: {
            "domain-host.recordSet:get:jive.sh/docs/cname": 'Error: repository:1444982662 has no grant of "read" on the recordSet "jive.sh/docs/cname"',
          },
        });
        const refusedGet = await deploy("Production", mainContext);
        expect(refusedGet.exitCode).toBe(1);
        expect(refusedGet.stderr).toContain('domain-host.recordSet get requires the "read" permission on "jive.sh/docs/cname"');

        // Refusal on domain-host.recordSet create fails CI hard (exitCode 1).
        fake.write({
          ...emptySite,
          domain: Option.some("docs.jive.sh"),
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          refusals: { "domain-host.recordSet:create": 'Error: repository:1444982662 has no grant of "write" on the recordSet "jive.sh/docs/cname"' },
        });
        const refusedDns = await deploy("Production", mainContext);
        expect(refusedDns.exitCode).toBe(1);
        expect(refusedDns.stderr).toContain('domain-host.recordSet create requires the "write" permission on "jive.sh/docs/cname"');

        // Server-side CNAME conflict (existing A record set at the same hostname) fails CI hard (exitCode 1).
        fake.write({
          ...emptySite,
          domain: Option.some("docs.jive.sh"),
          zones: [{ id: "jive.sh", name: "jive.sh", nameServers: ["ns1.cloudflare.com"] }],
          recordSets: [{ id: "jive.sh/docs/a", zone: "jive.sh", name: "docs", type: "A", values: ["185.199.108.153"], ttlSeconds: Option.none() }],
        });
        const conflictDns = await deploy("Production", mainContext);
        expect(conflictDns.exitCode).toBe(1);
        expect(conflictDns.stderr).toContain('Conflicting A record set already exists at "docs" in zone "jive.sh"');
      } finally {
        writeFileSync(fixturePkgPath, originalPkg);
      }
    });
  });
});

describe("create and audit", () => {
  const audit = (args: ReadonlyArray<string> = [], env: Record<string, string> = {}) => run(["bun", cli, "cicd", "audit", ...args], { cwd: created, env });

  beforeAll(async () => {
    const { exitCode, stderr } = await run(["bun", cli, "create", created, "--name", "@acme/docs", "--domain", "docs.example.com", "--skip-install"], {
      cwd: fixture,
      env: {},
    });
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(readFileSync(join(created, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(PackageJsonSchema));

    const build = await run(["bun", cli, "cicd", "build"], { cwd: created, env: {} });
    expect({ exitCode: build.exitCode, stderr: build.exitCode === 0 ? "" : build.stderr }).toEqual({ exitCode: 0, stderr: "" });

    const installed = join(Bun.resolveSync("@types/bun/package.json", checkout), "../../..");
    mkdirSync(join(created, "node_modules"));
    const abstract = "jive-abstract-app-cloudflare-pages";
    symlinkSync(checkout, join(created, "node_modules", abstract));
    for (const name of readdirSync(installed).filter((each) => each !== abstract)) symlinkSync(join(installed, name), join(created, "node_modules", name));
    expect((await run(["git", "init", "--quiet", "."], { cwd: created, env: {} })).exitCode).toBe(0);
  });

  test("audit passes on a created package", async () => {
    const { exitCode, stderr } = await audit();
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stderr).toContain("dist is ready to deploy");
  });

  test("audit supports --all forwarding and handles JIVE_BUILD_TARGET (base, platform, and unknown targets)", async () => {
    const titlePath = join(created, "src", "title.ts");
    const titleTestPath = join(created, "src", "title.test.ts");
    writeFileSync(titlePath, "export const setTitle = (title: string): void => {\n  document.title = title;\n};\n");
    writeFileSync(
      titleTestPath,
      'import { expect, test } from "bun:test";\nimport { setTitle } from "./title";\n\ntest("is a function", () => {\n  expect(typeof setTitle).toBe("function");\n});\n',
    );
    try {
      const fullAudit = await audit(["--all"]);
      expect({ exitCode: fullAudit.exitCode, stderr: fullAudit.exitCode === 0 ? "" : fullAudit.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(fullAudit.stderr).toContain("JIVE_AUDIT_FULL is set");
      expect(fullAudit.stderr).toContain("dist is ready to deploy");

      const baseTarget = await audit([], { JIVE_BUILD_TARGET: "base" });
      expect({ exitCode: baseTarget.exitCode, stderr: baseTarget.exitCode === 0 ? "" : baseTarget.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(baseTarget.stderr).toContain("dist is ready to deploy");

      const platformTarget = await audit([], { JIVE_BUILD_TARGET: "linux-x64" });
      expect(platformTarget.exitCode).toBe(1);
      expect(platformTarget.stderr).toContain("dist/linux-x64/package.json");
      expect(platformTarget.stderr).not.toContain("dist is ready to deploy");

      const unknownTarget = await audit([], { JIVE_BUILD_TARGET: "bogus" });
      expect(unknownTarget.exitCode).toBe(1);
      expect(unknownTarget.stderr).toContain('Unknown JIVE_BUILD_TARGET "bogus"');
    } finally {
      rmSync(titlePath, { force: true });
      rmSync(titleTestPath, { force: true });
    }
  });

  test("audit fails when package.schema.json is missing, stale, or $schema is missing/wrong", async () => {
    const schemaPath = join(created, PACKAGE_SCHEMA_FILE);
    const originalSchema = readFileSync(schemaPath, "utf8");
    const packageJsonPath = join(created, "package.json");
    const originalPackageJson = readFileSync(packageJsonPath, "utf8");

    try {
      rmSync(schemaPath);
      const missing = await audit();
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("package.schema.json is missing");

      writeFileSync(schemaPath, "{}\n");
      const stale = await audit();
      expect(stale.exitCode).toBe(1);
      expect(stale.stderr).toContain("package.schema.json is out of date");

      writeFileSync(schemaPath, originalSchema);
      const parsed: Record<string, unknown> = JSON.parse(originalPackageJson);
      writeFileSync(packageJsonPath, `${JSON.stringify({ ...parsed, $schema: "./wrong.schema.json" }, JSON.parse("null"), 2)}\n`);
      const wrongRef = await audit();
      expect(wrongRef.exitCode).toBe(1);
      expect(wrongRef.stderr).toContain('must declare "$schema": "./package.schema.json"');

      const withoutSchema = Record.remove(parsed, "$schema");
      writeFileSync(packageJsonPath, `${JSON.stringify(withoutSchema, JSON.parse("null"), 2)}\n`);
      const missingRef = await audit();
      expect(missingRef.exitCode).toBe(1);
      expect(missingRef.stderr).toContain('must declare "$schema": "./package.schema.json"');
    } finally {
      writeFileSync(packageJsonPath, originalPackageJson);
      writeFileSync(schemaPath, originalSchema);
    }
  });

  test("src/template sample package decodes cleanly against PackageJsonSchema", () => {
    const templatePkg = readFileSync(resolve(checkout, "src/template/package.json"), "utf8");
    const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(PackageJsonSchema))(templatePkg);
    expect(decoded.name).toBe("example-app-cloudflare-pages");
    expect(decoded.jive["app-cloudflare-pages"]).toEqual({
      domain: Option.none(),
      previews: true,
    });
  });
});

test("dev writes package.schema.json, and again when package.json changes", async () => {
  const schema = join(created, "package.schema.json");
  const dev = Bun.spawn(["bun", cli, "dev"], { cwd: created, env: currentEnvironment(), stdout: "ignore", stderr: "pipe" });
  try {
    while (!existsSync(schema)) await Bun.sleep(50);
    rmSync(schema);
    const packageJson = readFileSync(join(created, "package.json"), "utf8");
    while (!existsSync(schema)) {
      writeFileSync(join(created, "package.json"), packageJson);
      await Bun.sleep(500);
    }
  } finally {
    dev.kill();
  }
  expect(await new Response(dev.stderr).text()).toContain(`Watching ${created} (package.json)`);
  expect(readFileSync(schema, "utf8")).toBe(renderPackageSchema(PackageJsonSchema));
});
