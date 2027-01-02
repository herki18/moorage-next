/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  CheckIcon,
  MessageSquareIcon,
  PlayIcon,
  RotateCcwIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { IS_DEV_VERSION } from "../devVersion";
import { WorkText } from "../mentions/WorkText";
import { StartDialog, type Pending } from "../pages/StartDialog";
import { setFirstStart, startThreadIn } from "../products/firstStart";
import type { WorkRowView } from "../products/model";
import { defaultCheckout, useCheckouts } from "../products/scope";
import { tieWhenSent } from "../products/store";
import { itemStatus, waitsForPerson } from "../shared/look";
import { useOpenTiedThread } from "./threadTies";
import { confirmAccept, confirmDone, RejectDialog, SendBackDialog } from "./WorkDialogs";
import { decide, useMayChangeWork } from "./workActions";
import { itemName, linesToAgree, nextStep, type Action } from "./workItem";

const ACTIONS: Record<Action, { readonly label: string; readonly icon: LucideIcon }> = {
  accept: { label: "Accept", icon: CheckIcon },
  reject: { label: "Reject", icon: XIcon },
  start: { label: "Start", icon: PlayIcon },
  work: { label: "Work on it", icon: MessageSquareIcon },
  "open-thread": { label: "Open thread", icon: MessageSquareIcon },
  "mark-done": { label: "Mark done", icon: CheckIcon },
  "send-back": { label: "Doesn't work", icon: RotateCcwIcon },
};

/** They change the item, so a guest who may only look can't press them. */
const CHANGES: ReadonlySet<Action> = new Set(["accept", "reject", "mark-done", "send-back"]);

/** What is happening now, and the buttons for it. It is coloured only while it waits for the person. */
export function WorkItemStrip({ row }: { readonly row: WorkRowView }) {
  const { handleNewThread } = useHandleNewThread();
  const checkouts = useCheckouts(row.project);
  const checkout = defaultCheckout(checkouts, usePrimaryEnvironmentId(), [row.project]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [sendingBack, setSendingBack] = useState(false);
  const openThread = useOpenTiedThread();
  const readOnly = !useMayChangeWork();
  const { title, note, actions } = nextStep(row);
  const needsYou = waitsForPerson(itemStatus(row));
  const agree = linesToAgree(row);
  const name = itemName(row);
  /**
   * A new thread through T3 Code's New thread. On a Proposed item the click is the person's
   * accept. The item is tied to the thread once its first message is sent.
   */
  const workOnIt = async () => {
    if (row.state === "proposed") {
      const problem = await decide(row, "accept", "", true);
      if (problem)
        return void toastManager.add({
          type: "error",
          title: `${name} was not accepted`,
          description: problem.problem,
        });
    }
    // In a checkout of its Project, or one cloned for it.
    startThreadIn(row.project, null, async (projectRef, options) => {
      const opened = await handleNewThread(projectRef, options);
      if (opened !== null) tieWhenSent(opened.threadId, row.number);
    });
  };
  const act = (action: Action) => {
    if (action === "accept") return void confirmAccept(row);
    if (action === "reject") return setRejecting(true);
    if (action === "mark-done") return void confirmDone(row);
    if (action === "send-back") return setSendingBack(true);
    if (action === "open-thread") {
      const tie = row.threads?.findLast((entry) => entry.how === "worked_on");
      return tie ? openThread(tie) : undefined;
    }
    if (action === "start")
      return checkout
        ? setPending({ kind: "item", row })
        : setFirstStart({ projects: [row.project] });
    void workOnIt();
  };
  return (
    <section
      aria-label="What happens now"
      className={cn(
        "flex flex-wrap items-center gap-x-4 gap-y-2.5 border-y px-4 py-3 @lg/item:px-5",
        needsYou ? "border-decision/20 bg-decision/8 dark:bg-decision/16" : "bg-muted",
      )}
    >
      <div className="min-w-0 flex-[1_1_14rem]">
        <p className="text-sm font-semibold">{title}</p>
        <p
          className={cn(
            "text-sm [overflow-wrap:anywhere]",
            needsYou ? "text-foreground/90" : "text-muted-foreground",
          )}
        >
          <WorkText>{note}</WorkText>
        </p>
      </div>
      {actions.length > 0 ? (
        <div className="flex shrink-0 flex-wrap gap-2">
          {actions.map((action, index) => {
            const { label, icon: Icon } = ACTIONS[action];
            return (
              <Button
                key={action}
                size="sm"
                variant={needsYou && index === 0 ? "default" : "outline"}
                disabled={readOnly && CHANGES.has(action)}
                onClick={() => act(action)}
              >
                <Icon />
                {label}
              </Button>
            );
          })}
        </div>
      ) : null}
      {agree.length > 0 ? (
        <div className="w-full border-t border-decision/20 pt-2.5 text-sm">
          <p className="font-medium">
            Accepting also agrees to {agree.length === 1 ? "this rule" : "these rules"}:
          </p>
          <ul className="mt-1 flex list-disc flex-col gap-1 pl-5 leading-relaxed">
            {agree.map((line) => (
              <li key={line.number}>
                <WorkText>{line.text}</WorkText>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {IS_DEV_VERSION ? <StartDialog pending={pending} onClose={() => setPending(null)} /> : null}
      <RejectDialog row={row} open={rejecting} onClose={() => setRejecting(false)} />
      <SendBackDialog row={row} open={sendingBack} onClose={() => setSendingBack(false)} />
    </section>
  );
}
