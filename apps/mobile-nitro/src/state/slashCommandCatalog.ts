import { createSlashCommandCatalogAtom } from "@t3tools/client-runtime/slashCommandSettings";

import { environmentCatalog } from "./environmentCatalog.ts";
import { skillsEnvironment } from "../moorage/threadSkills.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentSession, serverEnvironment } from "./server.ts";

export const slashCommandCatalogAtom = createSlashCommandCatalogAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  configValueAtom: serverEnvironment.configValueAtom,
  providerCatalogs: serverEnvironment.providerCatalogs,
  managedSkills: skillsEnvironment.list,
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
});
