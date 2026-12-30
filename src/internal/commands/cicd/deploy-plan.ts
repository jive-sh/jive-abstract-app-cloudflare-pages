import { Effect, Option, Record, Schema, pipe } from "effect";
import {
  DeployPlan,
  PREVIEW_ENVIRONMENT,
  UnifiedDeployPlan,
  currentEnvironment,
  isEnvironment,
  type CicdConfig,
  type PipelineContext,
} from "jive-abstract-library";
import { makePipelineCommand } from "../../common/command";
import { appCloudflarePagesModules } from "../../modules";
import {
  ABSTRACT_KEY,
  DEFAULT_DEPLOY_VERB,
  DEFAULT_RUNNER,
  PREVIEW_DEPLOY_ENVIRONMENT,
  previewsEnabled,
  resolvedSiteDeployTarget,
} from "../../public/manifest";
import { cloudflarePagesPreviewUrl, cloudflarePagesProductionUrl } from "../../public/site-url";

const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";

/** Returns whether this pipeline run is eligible to deploy production in unified plan mode. */
export function isEligibleForProductionDeploy(context: PipelineContext, targetBranch: string): boolean {
  return (context.event.type === "COMMIT" || context.event.type === "DIRECT_WORKFLOW_RUN") && context.sourceBranch === targetBranch;
}

/** Formats a single planned Cloudflare Pages deployment into the unified `UnifiedDeployPlan` wire format. */
export function toUnifiedSiteDeployPlan(input: {
  readonly maybeCicd: Option.Option<CicdConfig>;
  readonly environment: string;
  readonly url: string;
}): UnifiedDeployPlan {
  const verb = Option.match(input.maybeCicd, {
    onNone: () => DEFAULT_DEPLOY_VERB,
    onSome: (cicd) => cicd.deploy.verb,
  });
  const runsOn = Option.match(input.maybeCicd, {
    onNone: () => DEFAULT_RUNNER,
    onSome: (cicd) => cicd.runsOn,
  });
  const requiredSecrets = Option.getOrElse(
    Option.flatMap(input.maybeCicd, (cicd) => Option.fromUndefinedOr(cicd.requiredSecrets)),
    () => [],
  );
  const ordering = Option.match(input.maybeCicd, {
    onNone: () => "sequential" as const,
    onSome: (cicd) => (cicd.deploy.sequentially ? ("sequential" as const) : ("parallel" as const)),
  });
  return {
    tasks: [
      {
        name: `${verb} ${input.environment}`,
        environment: input.environment,
        url: input.url,
        runsOn,
        requiredSecrets,
      },
    ],
    ordering,
  };
}

export const deployPlan = makePipelineCommand(
  "deploy-plan",
  "print the unified deploy plan (or, when JIVE_DEPLOY_ENVIRONMENT is set, the legacy per-environment deploy decision) as JSON",
  function* (context) {
    const { jive } = yield* (yield* appCloudflarePagesModules.Package).load();
    const config = jive[ABSTRACT_KEY];
    const maybeTarget = resolvedSiteDeployTarget(jive.cicd);
    const hasPreviews = previewsEnabled({ config, maybeCicd: jive.cicd });
    const maybeEnvironment = yield* Effect.sync(() =>
      pipe(
        Record.get(currentEnvironment(), DEPLOY_ENVIRONMENT_ENV_VAR_NAME),
        Option.filter((value) => value.length > 0),
      ),
    );
    const productionUrl = cloudflarePagesProductionUrl({ repository: context.repository, domain: config.domain });
    const previewUrl = cloudflarePagesPreviewUrl({ repository: context.repository, context });

    if (Option.isSome(maybeEnvironment)) {
      const environment = maybeEnvironment.value;
      if (isEnvironment(environment, PREVIEW_ENVIRONMENT)) {
        if (!hasPreviews) {
          return yield* Effect.fail(`"${environment}" is disabled for this package (jive.${ABSTRACT_KEY}.previews is false)`);
        }
        yield* Effect.log(`${environment} will be served at ${previewUrl}`);
        const encoded = yield* pipe(
          Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })({ deploy: true, url: previewUrl }),
          Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
        );
        process.stdout.write(`${JSON.stringify(encoded)}\n`);
        return;
      }
      if (Option.isNone(maybeTarget) || maybeTarget.value.environment !== environment) {
        return yield* Effect.fail(`"${environment}" is not an environment this package deploys its site to`);
      }
      yield* Effect.log(`${environment} is served at ${productionUrl}`);
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })({ deploy: true, url: productionUrl }),
        Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    let unifiedPlan: UnifiedDeployPlan;
    if (context.event.type === "PULL_REQUEST") {
      if (hasPreviews) {
        yield* Effect.log(`${PREVIEW_DEPLOY_ENVIRONMENT} will be served at ${previewUrl}`);
        unifiedPlan = toUnifiedSiteDeployPlan({ maybeCicd: jive.cicd, environment: PREVIEW_DEPLOY_ENVIRONMENT, url: previewUrl });
      } else {
        yield* Effect.log(`Skipping Cloudflare Pages preview deploy: jive.${ABSTRACT_KEY}.previews is false`);
        unifiedPlan = { tasks: [], ordering: "sequential" };
      }
    } else if (Option.isSome(maybeTarget) && isEligibleForProductionDeploy(context, maybeTarget.value.branch)) {
      yield* Effect.log(`${maybeTarget.value.environment} is served at ${productionUrl}`);
      unifiedPlan = toUnifiedSiteDeployPlan({ maybeCicd: jive.cicd, environment: maybeTarget.value.environment, url: productionUrl });
    } else {
      yield* Effect.log(`Skipping Cloudflare Pages deploy: branch "${context.sourceBranch}" on event ${context.event.type} does not deploy to production`);
      unifiedPlan = { tasks: [], ordering: "sequential" };
    }

    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(unifiedPlan),
      Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);
