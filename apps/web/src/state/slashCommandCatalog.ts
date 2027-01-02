import { createSlashCommandCatalogAtom } from "@t3tools/client-runtime/slashCommandSettings";

import { environmentCatalog } from "../connection/catalog";
import { skillsEnvironment } from "../moorage/products/store";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

export const slashCommandCatalogAtom = createSlashCommandCatalogAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  providerCatalogs: serverEnvironment.providerCatalogs,
  managedSkills: skillsEnvironment.list,
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});
