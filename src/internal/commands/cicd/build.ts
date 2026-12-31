import { Option } from "effect";
import { OSPlatform, buildPackageManifest } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { appCloudflarePagesModules } from "../../modules";
import { validateAppCloudflarePagesManifest } from "../../modules/package/impl";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const build = makeCicdCommand(
  "build",
  "validate package.json, write package.schema.json, run the package's build script, and verify outputDir/index.html",
  function* () {
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    const manifestInput = { rootDir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() };
    const packageJson = yield* buildPackageManifest(manifestInput, validateAppCloudflarePagesManifest);
    yield* (yield* appCloudflarePagesModules.Site).build(packageJson.jive[ABSTRACT_KEY]);
  },
);
