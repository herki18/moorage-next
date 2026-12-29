/**
 * Moorage Next: the one folder of a computer for what agents make gives clones and new projects
 * their default. Worktrees go by T3 Code's own setting, which choosing the folder writes.
 */

/** Where new clones are offered to go. Empty when nobody chose a place. */
export const clonesSetting = (settings: {
  readonly addProjectBaseDirectory: string;
  readonly agentFolder?: string;
}) => settings.addProjectBaseDirectory || projectsSetting(settings.agentFolder);

/** Where projects started here go. Empty for the server's own data folder. */
export const projectsSetting = (agentFolder: string | undefined) => {
  const folder = (agentFolder ?? "").replace(/[\\/]+$/, "");
  return folder === "" ? "" : `${folder}/projects`;
};
