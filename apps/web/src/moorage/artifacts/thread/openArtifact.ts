/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DragEvent } from "react";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { openExpandedImagePreview } from "~/components/chat/ExpandedImageDialog";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { moorageSurface } from "../../panel/surface";
import { artifactsEnvironment } from "../data";
import { isSendable, type Artifact } from "../kinds";
import { picturesAround } from "../picturesAround";
import { dragText } from "./artifactFiles";
import { setCitedWords } from "./citedWords";

// Keep the Products store out of this file: it starts reading as it loads, and every message loads this.

interface Named {
  readonly number: number;
  readonly title?: string;
}

/**
 * Opens an artifact beside its thread, in the place of the tab it was chosen in, else of the one
 * that is open. One that has a tab of its own is shown there.
 */
export function openThreadArtifact(
  threadRef: ScopedThreadRef,
  { number, title = "Artifact" }: Named,
  chosenIn?: string,
) {
  setCitedWords(threadRef, null);
  const store = useRightPanelStore.getState();
  const { surfaces, activeSurfaceId } = selectThreadRightPanelState(store.byThreadKey, threadRef);
  const surface = moorageSurface("artifact", String(number), title);
  const open = surfaces.filter((entry) => entry.kind === "moorage" && entry.view === "artifact");
  const replaced = open.some(({ id }) => id === surface.id)
    ? undefined
    : (chosenIn ?? (open.find(({ id }) => id === activeSurfaceId) ?? open[0])?.id);
  store.openMoorage(threadRef, surface, replaced);
}

/** Opens an artifact in a tab of its own, beside the one that is open. */
export const openArtifactInTab = (
  threadRef: ScopedThreadRef,
  { number, title = "Artifact" }: Named,
) =>
  useRightPanelStore
    .getState()
    .openMoorage(threadRef, moorageSurface("artifact", String(number), title));

/** Opens the artifact a citation comes from, known only by its number, at the cited words. */
export async function openCitedArtifact(
  threadRef: ScopedThreadRef,
  number: number,
  { text }: Pick<AssistantCitation, "text">,
) {
  const read = await executeAtomQuery(
    appAtomRegistry,
    artifactsEnvironment.artifact({
      environmentId: threadRef.environmentId,
      input: { number },
    }),
    { reportFailure: false, reportDefect: false },
  );
  openThreadArtifact(threadRef, read._tag === "Success" ? read.value : { number });
  setCitedWords(threadRef, { number, text });
}

/** Opens the list of what a thread holds, beside it. */
export function openThreadArtifacts(threadRef: ScopedThreadRef) {
  useRightPanelStore
    .getState()
    .openMoorage(threadRef, moorageSurface("artifacts", "thread", "Artifacts"));
}

/** Opens one picture in T3 Code's viewer, whose arrows walk through those beside it. */
export async function openPicture(
  threadRef: ScopedThreadRef,
  artifact: Artifact,
  list: ReadonlyArray<Artifact>,
) {
  const { environmentId } = threadRef;
  const preview = await picturesAround({ environmentId, artifact }, list);
  if (preview) openExpandedImagePreview(scopedThreadKey(threadRef), preview);
  else toastManager.add({ type: "error", title: "Could not open this picture" });
}

/** Lets an artifact be dropped on the message box, the way a file from the tree is. */
export const dragArtifact = (environmentId: EnvironmentId, artifact: Artifact) =>
  isSendable(artifact)
    ? {
        draggable: true,
        onDragStart: (event: DragEvent) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(
            COMPOSER_MENTION_DRAG_TYPE,
            dragText({ environmentId, number: artifact.number }),
          );
        },
      }
    : {};
