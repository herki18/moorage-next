import { useAtomValue } from "@effect/atom-react";
import { skillErrorMessage } from "@t3tools/client-runtime/moorage-skills";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type MoorageLocalSkill,
  type MoorageLocalSkillReadInput,
  type MoorageSkillBinary,
  type MoorageSkillDetail,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  type MoorageSkillPublishInput,
  type MoorageSkillRevisionDetail,
  type MoorageSkillSummary,
  type MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";
import * as Schema from "effect/Schema";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, useMessages } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentQueryDataAtom, useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import {
  keepsSkillsAtom,
  send,
  skillsEnvironment,
  skillsServerAtom,
  useProductsState,
} from "../products/store";
import { unsentData } from "./skillContent";

const isNotFound = Schema.is(MoorageSkillNotFoundError);

const NO_SKILLS: ReadonlyArray<MoorageSkillSummary> = [];
const NO_LOCAL_SKILLS: ReadonlyArray<MoorageLocalSkill> = [];
const NO_SUGGESTIONS: ReadonlyArray<MoorageSkillProposal> = [];
const NOWHERE = Atom.make(false);

export function useSkillsHome() {
  const { home } = useProductsState();
  const environmentId = useAtomValue(skillsServerAtom);
  const keepsSkills = useAtomValue(
    home.server === null ? NOWHERE : keepsSkillsAtom(home.server.id),
  );
  return { home, environmentId, keepsSkills: home.server !== null && keepsSkills };
}

function useSkillsQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null) {
  const m = useMessages();
  const { data, error, failure, isPending, refresh } = useEnvironmentQuery(atom);
  return {
    data,
    loading: atom !== null && data === null && error === null,
    refreshing: isPending,
    error: failure === null ? error : skillErrorMessage(failure, m),
    failure,
    refresh,
  };
}

export function useSkillsList() {
  const { environmentId } = useSkillsHome();
  const { data, loading, error, refresh } = useSkillsQuery(
    environmentId === null
      ? null
      : skillsEnvironment.list({ environmentId, input: { includeRetired: true } }),
  );
  return { skills: data?.skills ?? NO_SKILLS, loading, error, retry: refresh };
}

export function useSkillDetail(name: string | null) {
  const { environmentId } = useSkillsHome();
  const { data, loading, error, failure, refresh } = useSkillsQuery(
    environmentId === null || name === null
      ? null
      : skillsEnvironment.get({ environmentId, input: { name } }),
  );
  return { detail: data, loading, notFound: isNotFound(failure), error, refresh };
}

export function useSkillRevision(name: string | null, rev: number | null) {
  const { environmentId } = useSkillsHome();
  const { data, loading, error, refresh } = useSkillsQuery(
    environmentId === null || name === null || rev === null
      ? null
      : skillsEnvironment.revision({ environmentId, input: { name, rev } }),
  );
  return { revision: data, loading, error, refresh };
}

/** The content of a file that is not text, from memory while it is not on the server yet. Null reads nothing. */
export function useSkillFileData(binary: MoorageSkillBinary | null) {
  const { environmentId } = useSkillsHome();
  const unsent = binary === null ? undefined : unsentData(binary);
  const { data, error } = useSkillsQuery(
    environmentId === null || binary === null || unsent !== undefined
      ? null
      : skillsEnvironment.file({ environmentId, input: { digest: binary.digest } }),
  );
  return { data: unsent ?? data?.data ?? null, error };
}

/** The skills agents on the server have by themselves. Looked for while `open`. */
export function useLocalSkills(open: boolean) {
  const { environmentId } = useSkillsHome();
  const { data, loading, refreshing, error, refresh } = useSkillsQuery(
    environmentId === null || !open
      ? null
      : skillsEnvironment.localList({ environmentId, input: {} }),
  );
  return { skills: data?.skills ?? NO_LOCAL_SKILLS, loading, refreshing, error, retry: refresh };
}

export function useLocalSkillFiles(input: MoorageLocalSkillReadInput) {
  const { environmentId } = useSkillsHome();
  const { data, error, refresh } = useSkillsQuery(
    environmentId === null ? null : skillsEnvironment.localRead({ environmentId, input }),
  );
  return { files: data?.files ?? null, error, retry: refresh };
}

export async function readSkillFileOnce(binary: MoorageSkillBinary): Promise<Uint8Array | null> {
  const unsent = unsentData(binary);
  if (unsent !== undefined) return unsent;
  const environmentId = appAtomRegistry.get(skillsServerAtom);
  if (environmentId === null) return null;
  const result = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.file({ environmentId, input: { digest: binary.digest } }),
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" ? result.value.data : null;
}

/** Every suggestion that waits for a person. Their files come with `useSkillSuggestion`. */
export function useSkillSuggestions() {
  const { environmentId } = useSkillsHome();
  const { data, loading, refreshing, error, refresh } = useSkillsQuery(
    environmentId === null
      ? null
      : skillsEnvironment.proposals({ environmentId, input: { status: "pending" } }),
  );
  return {
    suggestions: data?.proposals ?? NO_SUGGESTIONS,
    loading,
    refreshing,
    error,
    retry: refresh,
  };
}

const waitingSuggestionsAtom = Atom.make((get) => {
  const environmentId = get(skillsServerAtom);
  if (environmentId === null) return NO_SUGGESTIONS;
  const waiting = skillsEnvironment.proposals({ environmentId, input: { status: "pending" } });
  return get(environmentQueryDataAtom(waiting))?.proposals ?? NO_SUGGESTIONS;
});

/** The same without its state: the chat redraws only when a suggestion comes, changes or goes. */
export const useWaitingSkillSuggestions = () => useAtomValue(waitingSuggestionsAtom);

export function useSkillSuggestion(proposalId: string) {
  const { environmentId } = useSkillsHome();
  return useSkillsQuery(
    environmentId === null
      ? null
      : skillsEnvironment.proposal({ environmentId, input: { proposalId } }),
  );
}

const answersThreadSkillsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .moorageThreadSkills === true,
  ),
);

/** Whether a server says what its threads get. Asking an older one ends its open requests. */
export const useAnswersThreadSkills = (environmentId: EnvironmentId | null) =>
  useAtomValue(environmentId === null ? NOWHERE : answersThreadSkillsAtom(environmentId));

type ThreadSkillsInput = Parameters<typeof skillsEnvironment.forThread>[0]["input"];

/** What a thread gets, as the server that runs it says. Null `input` asks nothing. */
export function useThreadSkills(environmentId: EnvironmentId, input: ThreadSkillsInput | null) {
  const answers = useAnswersThreadSkills(environmentId);
  return useSkillsQuery(
    answers && input !== null ? skillsEnvironment.forThread({ environmentId, input }) : null,
  );
}

export async function readThreadSkillsOnce(
  environmentId: EnvironmentId,
  input: ThreadSkillsInput,
): Promise<MoorageThreadSkills | null> {
  if (!appAtomRegistry.get(answersThreadSkillsAtom(environmentId))) return null;
  const result = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.forThread({ environmentId, input }),
    { reportFailure: false, reportDefect: false, refresh: true },
  );
  return result._tag === "Success" ? result.value : null;
}

/** While the server is away nobody knows, and the controls then say that it is. */
export function useMayChangeSkills(): boolean {
  const { server, connected } = useProductsState().home;
  const allowed = useAtomValue(skillsEnvironment.publish.permissionAtom(server?.id ?? null));
  return !connected || allowed;
}

/** What to tell the person about a change that was not kept. */
export const skillProblem = (
  { error }: { readonly problem: string; readonly error?: unknown },
  resolve: MessageResolver,
): string =>
  error === undefined
    ? resolve(msg("The server that keeps your skills is not connected. Try again when it is back."))
    : skillErrorMessage(error, resolve);

export const publishSkill = (input: MoorageSkillPublishInput) =>
  send(skillsEnvironment.publish, input);

export async function readSkillDetailOnce(
  environmentId: EnvironmentId,
  name: string,
): Promise<MoorageSkillDetail | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.get({ environmentId, input: { name } }),
    { reportFailure: false, reportDefect: false, refresh: true },
  );
  return result._tag === "Success" ? result.value : null;
}

export async function readSkillRevisionOnce(
  environmentId: EnvironmentId,
  name: string,
  rev: number,
): Promise<MoorageSkillRevisionDetail | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.revision({ environmentId, input: { name, rev } }),
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success" ? result.value : null;
}
