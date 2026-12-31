import { makeDeployCommand } from "../../common/command";
import { requirePipelineIdentity } from "../../common/pipeline-identity";
import { appCloudflarePagesModules } from "../../modules";

export const deploy = makeDeployCommand(
  "deploy",
  "deploy the built site to Cloudflare Pages (isolated Preview on pull requests; Production on main with custom domain and domain-host DNS reconciliation)",
  function* ({ environment, context }) {
    yield* requirePipelineIdentity();
    yield* (yield* appCloudflarePagesModules.Deployer).deploy({ environment, context });
  },
);
