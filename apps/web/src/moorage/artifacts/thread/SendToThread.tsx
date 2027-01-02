/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { threadRecentUse } from "@t3tools/shared/paletteSearch";
import { MessageSquarePlusIcon } from "lucide-react";
import { useState } from "react";

import {
  filterCommandPaletteGroups,
  ITEM_ICON_CLASS,
  RECENT_THREAD_LIMIT,
  type CommandPaletteActionItem,
} from "~/components/CommandPalette.logic";
import { useCommandPaletteThreadItems } from "~/components/CommandPaletteThreadItems";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { resolveThreadActionProjectRef } from "~/lib/chatThreadActions";
import { type OpenThread, projectToStart, startThreadIn } from "../../products/firstStart";
import { contextInScope, useProjectScope } from "../../products/scope";
import { isSendable, type ArtifactAt } from "../kinds";
import { ArtifactDialog } from "./ArtifactDialog";
import { sendArtifact } from "./pendingArtifacts";

/** Asks for a thread, then opens it with the artifact in its message box. It sends nothing. */
export function SendToThread({
  sent: { environmentId, artifact },
  words,
  onClose,
}: {
  readonly sent: ArtifactAt;
  /** Written into the message beside it, such as the comments on it. */
  readonly words?: string | undefined;
  readonly onClose: () => void;
}) {
  const { number, title } = artifact;
  const send = (target: string) => {
    if (isSendable(artifact)) sendArtifact(target, { environmentId, number, title });
    if (words !== undefined) sendArtifact(target, { words });
  };
  const [query, setQuery] = useState("");
  const { threadItems } = useCommandPaletteThreadItems({
    activeThread: null,
    threadSearchQuery: "",
  });
  const { activeThread, activeDraftThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const scope = useProjectScope();
  const project = projectToStart(scope, activeThread ?? activeDraftThread);
  const projectRef = resolveThreadActionProjectRef(
    contextInScope(scope, {
      activeThread: activeThread ?? undefined,
      activeDraftThread,
      defaultProjectRef,
      handleNewThread,
    }),
  );

  const usedAt = ({ threadSearch }: CommandPaletteActionItem) =>
    threadSearch ? threadRecentUse(threadSearch) : 0;
  const recent = threadItems.toSorted((a, b) => usedAt(b) - usedAt(a));
  const threads = recent.map((item): CommandPaletteActionItem => ({
    ...item,
    run: async () => {
      if (item.threadRef) send(scopedThreadKey(item.threadRef));
      await item.run();
    },
  }));
  const newThread: CommandPaletteActionItem = {
    kind: "action",
    value: "action:moorage-send-new-thread",
    searchTerms: ["new thread"],
    title: "New thread",
    icon: <MessageSquarePlusIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const start: OpenThread = async (ref, options) => {
        const draft = await handleNewThread(ref, options);
        if (draft) send(draft.draftId);
        else toastManager.add({ type: "error", title: "Could not start a new thread" });
      };
      // A Project whose code is on no computer yet gets it first, as any new thread there does.
      if (project) return startThreadIn(project, null, start);
      if (projectRef) return void (await start(projectRef));
      toastManager.add({ type: "error", title: "Choose a project first" });
    },
  };
  const groups = filterCommandPaletteGroups({
    activeGroups: [
      { value: "actions", label: `Send “${title}” to`, items: [newThread] },
      { value: "recent-threads", label: "Threads", items: threads.slice(0, RECENT_THREAD_LIMIT) },
    ],
    query,
    isInSubmenu: false,
    projectSearchItems: [],
    threadSearchItems: threads,
  });
  return (
    <ArtifactDialog
      title="Send to a thread"
      placeholder="Find a thread…"
      action="Choose"
      empty="No thread has that name."
      query={query}
      groups={groups}
      onQuery={setQuery}
      onClose={onClose}
    />
  );
}
