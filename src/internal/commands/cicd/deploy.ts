import { makeDeployCommand } from "../../common/command";
import { requirePipelineIdentity } from "../../common/pipeline-identity";
import { appCloudflarePagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "deploy the built site to Cloudflare Pages (isolated Preview on pull requests, Production on main) through static-site-host.site",
  function* ({ environment, context }) {
    yield* requirePipelineIdentity();
    yield* (yield* appCloudflarePagesModules.Deployer).deploy({ environment, context });
  },
);
