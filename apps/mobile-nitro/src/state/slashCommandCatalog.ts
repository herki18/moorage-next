import { createSlashCommandCatalogAtom } from "@t3tools/client-runtime/slashCommandSettings";

import { environmentCatalog } from "./environmentCatalog.ts";
import { skillsEnvironment } from "../moorage/threadSkills.ts";
import { serverEnvironment } from "./server.ts";

export const slashCommandCatalogAtom = createSlashCommandCatalogAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  providerCatalogs: serverEnvironment.providerCatalogs,
  managedSkills: skillsEnvironment.list,
});
