import { interfaces } from "effective-modules";
import type { IDeployer } from "./deployer/interface";
import type { IJiveCli } from "./jive-cli/interface";
import type { IPackage } from "./package/interface";
import type { IScaffold } from "./scaffold/interface";
import type { ISite } from "./site/interface";
import type { IStaticSiteHost } from "./static-site-host/interface";

export enum AppCloudflarePagesModules {
  Package = "Package",
  Site = "Site",
  JiveCli = "JiveCli",
  StaticSiteHost = "StaticSiteHost",
  Deployer = "Deployer",
  Scaffold = "Scaffold",
}

export const appCloudflarePagesModules = interfaces<
  AppCloudflarePagesModules,
  {
    Package: IPackage;
    Site: ISite;
    JiveCli: IJiveCli;
    StaticSiteHost: IStaticSiteHost;
    Deployer: IDeployer;
    Scaffold: IScaffold;
  }
>(AppCloudflarePagesModules);
