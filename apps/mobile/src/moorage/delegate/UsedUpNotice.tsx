import { useAtomValue } from "@effect/atom-react";
import { handsWorkOver, usedUpNotice } from "@t3tools/client-runtime/moorage-delegation-text";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { useNowMinuteMs } from "../../lib/clock";
import { environmentPresentations } from "../../state/presentation";
import { composerDraftsAtom } from "../../state/use-composer-drafts";

interface Props {
  readonly draftKey: string;
  readonly environmentId: EnvironmentId;
  readonly thread: Pick<EnvironmentThreadShell, "modelSelection" | "runtime">;
}

/** Says that the account a message hands work over from is used up itself. */
export function UsedUpNotice(props: Props) {
  const asks = useAtomValue(composerDraftsAtom, (drafts) =>
    handsWorkOver(drafts[props.draftKey]?.text ?? ""),
  );
  return asks ? <Asked {...props} /> : null;
}

function Asked({ environmentId, thread }: Props) {
  const resolve = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const notice = usedUpNotice({
    presentations,
    environmentId,
    selection: thread.modelSelection,
    runtime: thread.runtime,
    now: useNowMinuteMs(),
    resolve,
  });
  if (notice === null) return null;
  return (
    <View className="px-4 pb-3">
      <Notice
        title={notice.title}
        message={notice.detail}
        icon="exclamationmark.triangle"
        tone="warning"
      />
    </View>
  );
}
