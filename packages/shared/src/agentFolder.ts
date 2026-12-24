/** Moorage Next: the one folder of a computer for what agents make gives the other places their defaults. */
const within = (agentFolder: string, name: string) => {
  const folder = agentFolder.replace(/[\\/]+$/, "");
  return folder === "" ? "" : `${folder}/${name}`;
};

/** Where new worktrees go, as a setting. Empty for the server's own data folder. */
export const worktreesSetting = (settings: {
  readonly worktreesDirectory: string;
  readonly agentFolder?: string;
}) => settings.worktreesDirectory || within(settings.agentFolder ?? "", "worktrees");

/** Where new clones are offered to go. Empty when nobody chose a place. */
export const clonesSetting = (settings: {
  readonly addProjectBaseDirectory: string;
  readonly agentFolder?: string;
}) => settings.addProjectBaseDirectory || projectsSetting(settings.agentFolder);

/** Where projects started here go. Empty for the server's own data folder. */
export const projectsSetting = (agentFolder: string | undefined) =>
  within(agentFolder ?? "", "projects");
