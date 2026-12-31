import { Option } from "effect";
import { OSPlatform, buildPackageManifest } from "jive-abstract-library";
import { makeCicdCommand } from "../../common/command";
import { appCloudflarePagesModules } from "../../modules";
import { validateAppCloudflarePagesManifestIn } from "../../modules/package/impl";
import { ABSTRACT_KEY, PackageJsonSchema } from "../../public/manifest";

export const build = makeCicdCommand(
  "build",
  "validate package.json, write package.schema.json, run `bun run build`, and verify dist/index.html",
  function* () {
    const rootDir = yield* (yield* OSPlatform).getCurrentDirectory();
    const manifestInput = { rootDir, schema: PackageJsonSchema, maybeJsonSchema: Option.none() };
    const packageJson = yield* buildPackageManifest(manifestInput, validateAppCloudflarePagesManifestIn(rootDir));
    yield* (yield* appCloudflarePagesModules.Site).build(packageJson.jive[ABSTRACT_KEY]);
  },
);
