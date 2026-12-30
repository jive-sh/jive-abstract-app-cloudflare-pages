import { Effect } from "effect";
import { OSPlatform, runLibraryHook } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { CLI_CMD_NAME } from "../../common/constants";
import { checkPackageJsonSchema } from "../../common/package-schema";
import { appCloudflarePagesModules } from "../../modules";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const audit = makeCicdCommand(
  "audit",
  "validate package.json and package.schema.json, type-check, test, lint and format-check the package's own code, then verify the built site is ready to deploy",
  function* () {
    const packageJson = yield* (yield* appCloudflarePagesModules.Package).load();
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    yield* checkPackageJsonSchema({
      rootDir,
      packageJsonSchemaRef: packageJson.$schema,
      schema: PackageJsonSchema,
      cliName: CLI_CMD_NAME,
    });
    yield* runLibraryHook("audit");
    const config = packageJson.jive[ABSTRACT_KEY];
    yield* (yield* appCloudflarePagesModules.Site).check(config);
    yield* Effect.log(`${config.outputDir} is ready to deploy`);
  },
);
