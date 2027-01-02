import {
  messageModelSelection,
  pickedQueuedModels,
} from "@t3tools/client-runtime/moorage-message-model";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails, environmentThreadShells } from "../state/threads";

/** What to send with a message to an existing thread, so it follows the thread to another account. */
export function threadMessageModel(
  ref: ScopedThreadRef,
  pick: ModelSelection,
): { readonly modelSelection?: ModelSelection } {
  const projection = appAtomRegistry.get(environmentThreadDetails.threadAtom(ref))?.projection;
  const thread =
    projection?.thread ?? appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  const modelSelection = thread
    ? messageModelSelection({
        pick,
        thread: thread.modelSelection,
        ahead: pickedQueuedModels(projection),
      })
    : pick;
  return modelSelection ? { modelSelection } : {};
}
