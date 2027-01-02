import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { handsWorkOver, usedUpNotice } from "@t3tools/client-runtime/moorage-delegation-text";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { GaugeIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import type { ComposerBannerStackItem } from "../../components/chat/ComposerBannerStack";
import { environmentPresentations } from "../../state/presentation";

const NOT_ASKED = Atom.make(null);
const holdMinute = () => () => undefined;

/** Says that the account a message hands work over from is used up itself. Reads limits only then. */
export function useUsedUpBanner(
  input: Pick<Parameters<typeof usedUpNotice>[0], "environmentId" | "selection" | "runtime"> & {
    /** Null while what is typed is no message to the agent. */
    readonly draft: string | null;
  },
): ReadonlyArray<ComposerBannerStackItem> {
  const m = useMessages();
  const asks = input.draft !== null && handsWorkOver(input.draft);
  const presentations = useAtomValue(
    asks ? environmentPresentations.presentationsWithProvidersAtom : NOT_ASKED,
  );
  const minute = useSyncExternalStore(
    asks ? minuteTick.subscribe : holdMinute,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  if (presentations === null) return [];
  const now = Date.parse(`${minute}:00Z`);
  const notice = usedUpNotice({ ...input, presentations, now, resolve: m });
  if (notice === null) return [];
  return [
    {
      id: "moorage-account-used-up",
      variant: "warning",
      icon: <GaugeIcon />,
      title: notice.title,
      description: notice.detail,
    },
  ];
}
