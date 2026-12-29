import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { RELEASE_REPOSITORY } from "@t3tools/shared/productName";

const T3_CODE_REPOSITORY = "pingdotgg/t3code";

/**
 * The GitHub repository a server updates from. The phone apps connect to T3 Code's servers too, whose
 * versions look like ours with higher numbers, and a server can only install its own product's.
 */
export const releaseRepositoryOf = (server: {
  readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "moorageArtifacts">;
}): string =>
  server.capabilities.moorageArtifacts === true ? RELEASE_REPOSITORY : T3_CODE_REPOSITORY;

/** T3 Code's address for its releases, in the repository a server updates from. */
export const releaseUrlIn = (repository: string, url: string): string =>
  url.replace(T3_CODE_REPOSITORY, repository);
