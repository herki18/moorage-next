import { useAtomValue } from "@effect/atom-react";
import { oneRepositorySpelling, repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import type { ProductEntry } from "@t3tools/client-runtime/moorage-sample-work";
import {
  projectsSeeingSkill,
  skillErrorMessage,
  skillFileChanges,
} from "@t3tools/client-runtime/moorage-skills";
import { selectGroupDefaultProject } from "@t3tools/client-runtime/state/project-grouping";
import {
  type AtomCommand,
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import {
  type MoorageSkillDetail,
  type MoorageSkillLifecycleInput,
  MoorageSkillNotFoundError,
  type MoorageSkillProposal,
  type MoorageSkillProposalDecisionInput,
  type MoorageSkillResetBindingInput,
  type MoorageSkillSetBindingInput,
  type MoorageSkillSummary,
  type MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";
import * as Schema from "effect/Schema";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg, useMessages } from "gt-react-native";
import { useState } from "react";

import { appAtomRegistry } from "../state/atom-registry";
import { useEnvironmentQuery } from "../state/query";
import { answersThreadSkillsAtom, skillsEnvironment, skillsHomeAtom } from "./products";

const isNotFound = Schema.is(MoorageSkillNotFoundError);
const NO_SKILLS: ReadonlyArray<MoorageSkillSummary> = [];
const NO_PROPOSALS: ReadonlyArray<MoorageSkillProposal> = [];

export const useSkillsHome = () => useAtomValue(skillsHomeAtom);

/** Reads a query and, when it fails, says so in the words the app uses for skills. */
function useSkillsQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null) {
  const query = useEnvironmentQuery(atom);
  const m = useMessages();
  const { failure } = query;
  const known =
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    String(failure._tag).startsWith("MoorageSkill");
  return {
    data: query.data,
    loading: atom !== null && query.data === null && query.error === null,
    error: known ? skillErrorMessage(failure, m) : query.error,
    failure,
    refresh: query.refresh,
  };
}

const listAtom = (environmentId: EnvironmentId) =>
  skillsEnvironment.list({ environmentId, input: { includeRetired: true } });
const pendingAtom = (environmentId: EnvironmentId) =>
  skillsEnvironment.proposals({ environmentId, input: { status: "pending" } });
const detailAtom = (environmentId: EnvironmentId, name: string) =>
  skillsEnvironment.get({ environmentId, input: { name } });

/** Every skill, retired ones too, and how many suggestions wait. */
export function useSkillsList() {
  const { environmentId } = useSkillsHome();
  const { data, ...query } = useSkillsQuery(
    environmentId === null ? null : listAtom(environmentId),
  );
  return {
    ...query,
    skills: data?.skills ?? NO_SKILLS,
    pendingProposals: data?.pendingProposals ?? 0,
  };
}

/** The suggestions that wait, also those for skills that do not exist yet. */
export function usePendingProposals() {
  const { environmentId } = useSkillsHome();
  const { data, ...query } = useSkillsQuery(
    environmentId === null ? null : pendingAtom(environmentId),
  );
  return { ...query, proposals: data?.proposals ?? NO_PROPOSALS };
}

export function useSkillDetail(name: string) {
  const { environmentId } = useSkillsHome();
  const { data, failure, ...query } = useSkillsQuery(
    environmentId === null ? null : detailAtom(environmentId, name),
  );
  return { ...query, detail: data, notFound: isNotFound(failure) };
}

export function useSkillVersion(name: string, rev: number | null) {
  const { environmentId } = useSkillsHome();
  return useSkillsQuery(
    environmentId === null || rev === null
      ? null
      : skillsEnvironment.revision({ environmentId, input: { name, rev } }),
  );
}

/** A suggestion's files, and those of the version it was made from. */
export function useProposalFiles(proposalId: string) {
  const { environmentId } = useSkillsHome();
  return useSkillsQuery(
    environmentId === null
      ? null
      : skillsEnvironment.proposal({ environmentId, input: { proposalId } }),
  );
}

/** The bytes of a file that is not text. */
export function useSkillFileContent(digest: string) {
  const { environmentId } = useSkillsHome();
  return useSkillsQuery(
    environmentId === null ? null : skillsEnvironment.file({ environmentId, input: { digest } }),
  );
}

/** What a thread's agent suggested and waits. Out of reach, it may be decided already. */
export function useThreadSuggestions(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<MoorageSkillProposal> {
  const { state } = useSkillsHome();
  const { proposals } = usePendingProposals();
  return state === "away"
    ? NO_PROPOSALS
    : proposals.filter(
        ({ actor: { thread } }) =>
          thread?.environmentId === environmentId && thread.threadId === threadId,
      );
}

const NOT_ANSWERED = Atom.make(false);

/** The managed skills a thread's next message can use, from the server that runs the thread. */
export function useThreadSkills(
  environmentId: EnvironmentId | null,
  {
    threadId,
    projectId,
  }: { readonly threadId?: ThreadId | undefined; readonly projectId?: ProjectId | undefined },
): MoorageThreadSkills | null {
  const answers = useAtomValue(
    environmentId === null ? NOT_ANSWERED : answersThreadSkillsAtom(environmentId),
  );
  const input =
    threadId !== undefined ? { threadId } : projectId !== undefined ? { projectId } : null;
  return useEnvironmentQuery(
    environmentId === null || !answers || input === null
      ? null
      : skillsEnvironment.forThread({ environmentId, input }),
  ).data;
}

/** Pull to refresh: the spinner stays until the server has answered. */
export function useSkillsRefresh(name?: string) {
  const { environmentId, state } = useSkillsHome();
  const [refreshing, setRefreshing] = useState(false);
  const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    executeAtomQuery(appAtomRegistry, atom, {
      refresh: true,
      reportFailure: false,
      reportDefect: false,
    });
  const refresh = async () => {
    // Without a connection nothing answers, and the page already says so.
    if (environmentId === null || state !== "here") return;
    setRefreshing(true);
    await Promise.all([
      name === undefined ? read(listAtom(environmentId)) : read(detailAtom(environmentId, name)),
      read(pendingAtom(environmentId)),
    ]);
    setRefreshing(false);
  };
  return { refreshing, refresh };
}

/** Whether this phone may change skills, and approve what agents suggest. */
export function useMayChangeSkills(): boolean {
  const { environmentId } = useSkillsHome();
  return useAtomValue(skillsEnvironment.publish.permissionAtom(environmentId));
}

/**
 * A checkout whose agents can read and change `skill`: one of the Projects that see it, on the
 * server that keeps skills. Null where there is none.
 */
export function findCheckoutForSkill(input: {
  readonly skill: Pick<MoorageSkillSummary, "scope">;
  readonly products: ReadonlyArray<ProductEntry>;
  readonly checkouts: ReadonlyArray<EnvironmentProject>;
  readonly environmentId: EnvironmentId | null;
  /** The Projects the Work tab shows, taken first. */
  readonly shownProjects: ReadonlyArray<string>;
}): EnvironmentProject | null {
  const candidates = projectsSeeingSkill(input.skill, input.products).flatMap((project) => {
    const key = repositoryKey(project.repository);
    if (key === null) return [];
    const checkout = selectGroupDefaultProject(
      input.checkouts.filter(
        ({ environmentId, isScratch, repositoryIdentity }) =>
          environmentId === input.environmentId &&
          !isScratch &&
          repositoryIdentity != null &&
          oneRepositorySpelling(repositoryGroupingKeyOf(repositoryIdentity)) === key,
      ),
    );
    return checkout === undefined ? [] : [{ slug: project.slug, checkout }];
  });
  const shown = candidates.find(({ slug }) => input.shownProjects.includes(slug));
  return (shown ?? candidates[0])?.checkout ?? null;
}

/** What the server answered, or what to tell the person. */
async function change<W, A, E>(
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: W }, A, E>,
  input: W,
): Promise<{ readonly value: A; readonly problem: null } | { readonly problem: string }> {
  const m = await getMessages();
  const { environmentId } = appAtomRegistry.get(skillsHomeAtom);
  if (environmentId === null)
    return { problem: m(msg("Still connecting to the server that keeps skills.")) };
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  );
  return result._tag === "Success"
    ? { value: result.value, problem: null }
    : { problem: skillErrorMessage(squashAtomCommandFailure(result), m) };
}

export const setSkillBinding = (input: MoorageSkillSetBindingInput) =>
  change(skillsEnvironment.setBinding, input);

export const resetSkillBinding = (input: MoorageSkillResetBindingInput) =>
  change(skillsEnvironment.resetBinding, input);

export const approveSkillProposal = (input: MoorageSkillProposalDecisionInput) =>
  change(skillsEnvironment.approveProposal, input);

export const rejectSkillProposal = (input: MoorageSkillProposalDecisionInput) =>
  change(skillsEnvironment.rejectProposal, input);

export const retireSkill = (input: MoorageSkillLifecycleInput) =>
  change(skillsEnvironment.retire, input);

/** The newest version for everybody, where it was only for one Project. */
export const endSkillTrial = (input: MoorageSkillLifecycleInput) =>
  change(skillsEnvironment.endTrial, input);

export const unretireSkill = (input: MoorageSkillLifecycleInput) =>
  change(skillsEnvironment.unretire, input);

/**
 * Publishes a new version with exactly the files of `rev`. With `movePinned` the places fixed to the
 * version in use now get it too.
 */
export async function restoreSkillVersion(
  { skill, headFiles }: MoorageSkillDetail,
  rev: number,
  movePinned: boolean,
): Promise<string | null> {
  const m = await getMessages();
  const { environmentId } = appAtomRegistry.get(skillsHomeAtom);
  if (environmentId === null) return m(msg("Still connecting to the server that keeps skills."));
  const old = await executeAtomQuery(
    appAtomRegistry,
    skillsEnvironment.revision({ environmentId, input: { name: skill.name, rev } }),
    { reportFailure: false, reportDefect: false },
  );
  if (old._tag !== "Success") return skillErrorMessage(squashAtomCommandFailure(old), m);
  const changes = skillFileChanges(headFiles, old.value.files);
  if (changes.length === 0) return m(msg`Version ${{ rev }} is the same as the current one.`);
  const sent = await change(skillsEnvironment.publish, {
    name: skill.name,
    expectedHeadRev: skill.headRev,
    changes,
    note: m(msg`Back to version ${{ version: rev }}`),
    ...(movePinned ? { movePinned } : {}),
  });
  return sent.problem;
}
