import { createSlashCommandCatalogAtom } from "@t3tools/client-runtime/slashCommandSettings";

import { environmentCatalog } from "../connection/catalog";
import { skillsEnvironment } from "../moorage/products/store";
import { serverEnvironment } from "./server";

export const slashCommandCatalogAtom = createSlashCommandCatalogAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  providerCatalogs: serverEnvironment.providerCatalogs,
  managedSkills: skillsEnvironment.list,
});
