import { cloneUrlForProtocol } from "@t3tools/shared/cloneUrl";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { repositoryKey, repositoryRemote } from "./repository.ts";

/** Nobody is there to answer a prompt, and a clone asks the same way. */
const NO_PROMPTS = {
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  LC_ALL: "C",
};

/**
 * What the repository's host calls its main branch, such as `master`. Null when this computer cannot
 * ask it, over HTTPS or SSH, within a few seconds.
 */
export const remoteMainBranch = Effect.fn("RemoteMainBranch.read")(function* (repository: string) {
  if (repositoryKey(repository) === null) return null;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const remote = repositoryRemote(repository);
  for (const url of new Set([remote, cloneUrlForProtocol(remote, "ssh")])) {
    if (url === null) continue;
    const listed = yield* git
      .execute({
        operation: "RemoteMainBranch.read",
        cwd: stateDir,
        args: ["ls-remote", "--symref", "--", url, "HEAD"],
        env: NO_PROMPTS,
        timeoutMs: 6_000,
      })
      .pipe(Effect.orElseSucceed(() => null));
    const branch = listed && /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed.stdout)?.[1];
    if (branch) return branch;
  }
  return null;
});
