import { useAtomValue } from "@effect/atom-react";
import { collectModelMentionsAndDelegations } from "@t3tools/client-runtime/moorage-delegation";
import {
  delegationAccount,
  delegationChipLabel,
  delegationChips,
} from "@t3tools/client-runtime/moorage-delegation-text";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react-native";
import { useMemo } from "react";

import { buildEnrichedModelReferences } from "../lib/enrichedLinkPresentation";
import type { SelectableMarkdownModel } from "../native/SelectableMarkdownText.types";
import { serverEnvironment } from "./server";

const EMPTY_MODELS: ReadonlyArray<SelectableMarkdownModel> = [];
const emptyModelsAtom = Atom.make(EMPTY_MODELS);

const modelMentionsAtom = Atom.family((key: string) => {
  const [environmentId, ...sources] = key.split("\n");
  const wanted = new Set(sources);
  return Atom.make((get) => {
    const providers =
      get(serverEnvironment.providersValueAtom(environmentId as EnvironmentId)) ?? [];
    const models: ReadonlyArray<SelectableMarkdownModel> = [
      ...buildEnrichedModelReferences(providers, wanted),
      ...delegationChips(providers, wanted).map((delegation) => ({
        source: delegation.source,
        label: delegation.title,
        providerLabel: delegation.accountName ?? delegation.providerName,
        driver: delegation.driver,
        iconUrl: delegation.iconUrl,
        delegation,
      })),
    ];
    const previous = Option.getOrUndefined(get.self<ReadonlyArray<SelectableMarkdownModel>>());
    // Provider status pushes do not change a message's chip labels or artwork.
    return previous?.length === models.length &&
      previous.every((model, index) => {
        const next = models[index]!;
        return (
          model.source === next.source &&
          model.label === next.label &&
          model.providerLabel === next.providerLabel &&
          model.iconUrl === next.iconUrl
        );
      })
      ? previous
      : models;
  }).pipe(Atom.withLabel("mobile:model-mentions"));
});

export function useModelMentions(environmentId: EnvironmentId | undefined, markdown: string) {
  const m = useMessages();
  const sources = [
    ...new Set(collectModelMentionsAndDelegations(markdown).map((mention) => mention.source)),
  ].sort();
  const models = useAtomValue(
    environmentId && sources.length
      ? modelMentionsAtom([environmentId, ...sources].join("\n"))
      : emptyModelsAtom,
  );
  return useMemo(
    () =>
      models.some(({ delegation }) => delegation)
        ? models.map((model) =>
            model.delegation
              ? {
                  ...model,
                  label: delegationChipLabel(model.delegation, m),
                  providerLabel: delegationAccount(model.delegation, m),
                }
              : model,
          )
        : models,
    [models, m],
  );
}
