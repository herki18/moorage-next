import { createServerUpdateNoticeAtom } from "@t3tools/client-runtime/moorage-server-update";
import { createSlashCommandCatalogAtom } from "@t3tools/client-runtime/slashCommandSettings";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import {
  createOutdatedServerDescriptionCommand,
  createOutdatedServerUpdateCommand,
} from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentSession } from "./session";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
  omitRefreshedProviders: true,
});
export const describeOutdatedServer = createOutdatedServerDescriptionCommand(connectionAtomRuntime);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});
export const slashCommandCatalogAtom = createSlashCommandCatalogAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  providerCatalogs: serverEnvironment.providerCatalogs,
  providersValueAtom: serverEnvironment.providersValueAtom,
});
export const serverUpdateNoticeAtom = createServerUpdateNoticeAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  updateSummaryValueAtom: serverEnvironment.updateSummaryValueAtom,
});
