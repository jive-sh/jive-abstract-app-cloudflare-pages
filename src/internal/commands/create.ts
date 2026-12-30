import { Array as Arr, Effect, Option, pipe } from "effect";
import { effunct } from "effective-modules";
import { Cli } from "jive-abstract-library";
import { basename, resolve } from "node:path";
import { version } from "../../../package.json";
import { layerLive } from "../common/layer";
import { appCloudflarePagesModules } from "../modules";

const USAGE = "usage: jive-app-cloudflare-pages create <directory> [--name <package>] [--domain <hostname>] [--no-previews] [--skip-install]";

/** `jive-app-cloudflare-pages create <directory>`: scaffolds a new package extending this abstract. */
export const create = Cli.command({
  description: "create a new static site package served by Cloudflare Pages",
  flags: {
    name: Cli.flag.string({ description: "the package's npm name (default: the directory's name)" }),
    domain: Cli.flag.string({
      description: 'the custom domain to serve production at, e.g. "docs.example.com" (default: none, served at <project>.pages.dev)',
    }),
    "no-previews": Cli.flag.boolean({ description: "disable pull-request Preview deployments (enabled by default)" }),
    "skip-install": Cli.flag.boolean({ description: "only write the files; skip bun install" }),
  },
  *run({ flags, args }) {
    const maybeDirectory = Arr.head(args);
    if (Option.isNone(maybeDirectory) || args.length > 1) {
      return yield* Effect.andThen(Effect.logError(USAGE), Effect.fail(new Cli.CliError({ message: USAGE, exitCode: 2 })));
    }
    const directory = resolve(maybeDirectory.value);
    const scaffold = {
      packageName: Option.getOrElse(flags.name, () => basename(directory)),
      domain: flags.domain,
      previews: !flags["no-previews"],
      abstractVersion: version,
    };
    yield* pipe(
      effunct(function* () {
        const written = yield* (yield* appCloudflarePagesModules.Scaffold).create({ directory, scaffold, install: !flags["skip-install"] });
        yield* Effect.log(`Wrote ${written.length} files into ${directory}:\n  ${written.join("\n  ")}`);
      })(),
      Effect.provide(layerLive),
      // Cli.run leaves printing a command's own failure to the command, as the hooks do.
      Effect.catch((failure: string) => Effect.andThen(Effect.logError(`✗ ${failure}`), Effect.fail(new Cli.CliError({ message: failure, exitCode: 1 })))),
    );
  },
});
