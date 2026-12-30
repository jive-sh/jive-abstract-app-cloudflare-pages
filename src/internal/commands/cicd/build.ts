import { Effect } from "effect";
import { OSPlatform } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { PACKAGE_SCHEMA_FILE, writePackageJsonSchema } from "../../common/package-schema";
import { appCloudflarePagesModules } from "../../modules";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const build = makeCicdCommand(
  "build",
  "validate package.json, run the package's build script, verify outputDir/index.html, and write package.schema.json",
  function* () {
    const config = (yield* (yield* appCloudflarePagesModules.Package).load()).jive[ABSTRACT_KEY];
    yield* (yield* appCloudflarePagesModules.Site).build(config);
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    if (yield* writePackageJsonSchema({ rootDir, schema: PackageJsonSchema })) {
      yield* Effect.log(`Updated ${PACKAGE_SCHEMA_FILE}`);
    }
  },
);
