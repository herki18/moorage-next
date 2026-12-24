import { useAtomValue } from "@effect/atom-react";
import { createMoorageSkillsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-skills";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  MoorageSkillsForThreadInput,
  MoorageThreadSkills,
} from "@t3tools/contracts/moorageSkills";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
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

export const useThreadSkills = (environmentId: EnvironmentId, target: Target) =>
  useAtomValue(threadSkillsAtom(environmentId, target));
