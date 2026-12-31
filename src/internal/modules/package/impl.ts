import { Effect, FileSystem, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { loadPackageJson } from "jive-abstract-library";
import { PackageJsonSchema, crossFieldErrors, type PackageJson } from "../../public/manifest";
import { appCloudflarePagesModules } from "../index";
import type { IPackage } from "./interface";

/** Validates cross-field rules on a decoded `jive-abstract-app-cloudflare-pages` manifest. */
export function validateAppCloudflarePagesManifest(packageJson: PackageJson): Effect.Effect<void, string> {
  const errors = crossFieldErrors(packageJson);
  if (errors.length > 0) {
    return Effect.fail(`package.json is inconsistent:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
  }
  return Effect.void;
}

export class PackageImpl extends implementing(appCloudflarePagesModules.Package).uses(FileSystem.FileSystem) implements IPackage {
  *load(): EffectGen<PackageJson, string> {
    const packageJson = yield* pipe(
      loadPackageJson(PackageJsonSchema),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );
    yield* validateAppCloudflarePagesManifest(packageJson);
    return packageJson;
  }
}
