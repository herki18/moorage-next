/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { DragEvent } from "react";

import { COMPOSER_MENTION_DRAG_TYPE } from "~/components/chat/composerMentionDrag";
import { openExpandedImagePreview } from "~/components/chat/ExpandedImageDialog";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { moorageSurface } from "../../panel/surface";
import { lastScopeSlug } from "../../products/store";
import { artifactsEnvironment } from "../data";
import { isSendable, type Artifact } from "../kinds";
import { picturesAround } from "../picturesAround";
import { serverInAddress } from "../server";
import { dragText } from "./artifactFiles";

/** Opens an artifact beside its thread, in the place of the one that is open. */
export function openThreadArtifact(
  threadRef: ScopedThreadRef,
  { number, title = "Artifact" }: { readonly number: number; readonly title?: string },
) {
  const store = useRightPanelStore.getState();
  const open = selectThreadRightPanelState(store.byThreadKey, threadRef).surfaces.find(
    (surface) => surface.kind === "moorage" && surface.view === "artifact",
  );
  store.openMoorage(threadRef, moorageSurface("artifact", String(number), title), open?.id);
}

/** Opens an artifact known only by its number, such as a citation's, under its own name. */
export async function openNumberedArtifact(threadRef: ScopedThreadRef, number: number) {
  const read = await executeAtomQuery(
    appAtomRegistry,
    artifactsEnvironment.artifact({
      environmentId: threadRef.environmentId,
      input: { number },
    }),
    { reportFailure: false, reportDefect: false },
  );
  openThreadArtifact(threadRef, read._tag === "Success" ? read.value : { number });
}

/** Opens the list of what a thread holds, beside it. */
export function openThreadArtifacts(threadRef: ScopedThreadRef) {
  useRightPanelStore
    .getState()
    .openMoorage(threadRef, moorageSurface("artifacts", "thread", "Artifacts"));
}

/** The Artifacts page with only what one thread holds. */
export const threadArtifactsPage = ({ environmentId, threadId }: ScopedThreadRef) =>
  ({
    to: "/products/$projectSlug",
    params: { projectSlug: lastScopeSlug() },
    search: { view: "artifacts", thread: threadId, env: serverInAddress(environmentId) },
  }) as const;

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
