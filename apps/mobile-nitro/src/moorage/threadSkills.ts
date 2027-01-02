import { useAtomValue } from "@effect/atom-react";
import {
  disabledSkillsIn,
  mergeMoorageSkillsIntoProviderSkills,
  withoutDisabledSkills,
} from "@t3tools/client-runtime/providerSkills";
import { createMoorageSkillsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-skills";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  MoorageSkillsForThreadInput,
  MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import type { useThreadPicks } from "../features/modelPicker/ModelPicker.tsx";
import { serverEnvironment } from "../state/server.ts";
import { environmentThreadShells } from "../state/threads.ts";

interface Target {
  readonly threadId?: ThreadId | undefined;
  /** For a draft, the project it would start in. */
  readonly projectId?: ProjectId | undefined;
}

export const skillsEnvironment = createMoorageSkillsEnvironmentAtoms(connectionAtomRuntime, {
  threadShellAtom: (ref) => environmentThreadShells.threadShellAtom(ref),
});

const threadSkills = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, MoorageSkillsForThreadInput];
  return Atom.make((get): MoorageThreadSkills | null => {
    if (input.threadId === undefined && input.projectId === undefined) return null;
    // An older server can't even be asked: it does not know the request.
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.environment.capabilities.moorageThreadSkills !== true) return null;
    return Option.getOrNull(
      AsyncResult.value(get(skillsEnvironment.forThread({ environmentId, input }))),
    );
  }).pipe(Atom.withLabel("nitro:managed-skills"));
});

/** The managed skills a thread's next message can use, from the server that runs the thread. */
export const threadSkillsAtom = (environmentId: EnvironmentId, { threadId, projectId }: Target) =>
  threadSkills(JSON.stringify([environmentId, { threadId, projectId }]));

/**
 * An agent with the skills it can use, in every folder it scanned: its own, without those turned off
 * for agents, and the managed ones.
 */
function withThreadSkills(
  provider: ServerProvider,
  managed: MoorageThreadSkills | null,
  disabledSkills: ReadonlyArray<string>,
): ServerProvider {
  const usable = <Listed extends Pick<ServerProvider, "skills" | "slashCommands">>(
    listed: Listed,
  ): Listed => {
    const kept = withoutDisabledSkills(listed, provider.driver, disabledSkills);
    return {
      ...kept,
      skills: mergeMoorageSkillsIntoProviderSkills(kept.skills, managed, provider.driver),
    };
  };
  return {
    ...usable(provider),
    ...(provider.workspaceSnapshots
      ? { workspaceSnapshots: provider.workspaceSnapshots.map(usable) }
      : {}),
  };
}

/**
 * The composer's picks, whose agent has the skills the next message can use. Its chips and
 * its `/` and `$` menus then find them where T3 Code looks for the agent's own.
 */
export function usePicksWithThreadSkills(
  picks: ReturnType<typeof useThreadPicks>,
  { environmentId, threadId }: ScopedThreadRef,
  hasThread: boolean,
): ReturnType<typeof useThreadPicks> {
  const managed = useAtomValue(
    threadSkillsAtom(
      environmentId,
      hasThread ? { threadId } : { projectId: picks.projectId ?? undefined },
    ),
  );
  // The composer's menu and chips compare it, so a keystroke must not make a new one.
  const { config, projectId } = picks;
  const instanceId = picks.selection?.instanceId;
  const merged = useMemo(() => {
    if (!config) return config;
    const disabledSkills = disabledSkillsIn(config.settings, projectId);
    if (managed === null && disabledSkills.length === 0) return config;
    const providers = config.providers.map((provider) =>
      provider.instanceId === instanceId
        ? withThreadSkills(provider, managed, disabledSkills)
        : provider,
    );
    return { ...config, providers };
  }, [config, projectId, instanceId, managed]);
  return merged === config ? picks : { ...picks, config: merged };
}
