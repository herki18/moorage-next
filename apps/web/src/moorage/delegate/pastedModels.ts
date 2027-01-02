/* oxlint-disable t3code/no-untranslated-copy -- Moorage Next's own copy, English only */
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { modelMentionsFor } from "@t3tools/client-runtime/moorage-model-paste";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";

/** Tells a paste which computer's accounts the copied `text` names. Null when it names none. */
export const modelCopySource = (text: string, environmentId: EnvironmentId | null) =>
  environmentId === null || collectComposerModelMentions(text).length === 0
    ? null
    : encodeComposerContextFragment({ version: 1, source: { environmentId }, records: [] });

/** Pasted text with the accounts it names as the thread's own computer knows them. */
export function pastedModels(
  text: string,
  environmentId: EnvironmentId | null,
  copiedFrom: EnvironmentId | undefined,
): string {
  if (environmentId === null || !text.includes("model:")) return text;
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const pasted = modelMentionsFor({
    text,
    environmentId,
    copiedFrom,
    accounts: new Map(
      [...presentations.keys()].flatMap((id) => {
        const config = appAtomRegistry.get(serverEnvironment.configValueAtom(id));
        return config ? [[id, config.providers] as const] : [];
      }),
    ),
  });
  const computer = presentations.get(environmentId)?.entry.target.label ?? "this computer";
  for (const { name, id, replaced } of pasted.missing) {
    toastManager.add({
      type: "warning",
      title:
        name === null
          ? `“${id}” is another account on each of your computers`
          : `${name} is not on ${computer}`,
      description: replaced
        ? "The text now names any account of that provider. Click it to choose one."
        : "Choose another account with /delegate.",
    });
  }
  return pasted.text;
}
