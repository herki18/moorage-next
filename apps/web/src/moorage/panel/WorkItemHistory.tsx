import {
  workEventTitle,
  workEventWords,
  type WorkEvent,
} from "@t3tools/client-runtime/moorage-work-shapes";
import {
  CheckIcon,
  CircleCheckIcon,
  ListChecksIcon,
  MessageSquareIcon,
  PlayIcon,
  PlusIcon,
  RocketIcon,
  RotateCcwIcon,
  ServerIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";

import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import type { WorkRowView } from "../products/model";
import { Happening, Timeline } from "./Timeline";
import { timeAgo } from "./workItem";

const ICON: Record<WorkEvent["kind"], LucideIcon> = {
  filed: PlusIcon,
  accepted: CheckIcon,
  started: PlayIcon,
  stopped: RotateCcwIcon,
  "sent-back": RotateCcwIcon,
  "pull-request": PullRequestGlyph.pullRequest,
  note: MessageSquareIcon,
  spec: ListChecksIcon,
  merged: PullRequestGlyph.merged,
  "on-dev": ServerIcon,
  released: RocketIcon,
  done: CircleCheckIcon,
  rejected: XIcon,
};

/** Everything that happened to an item, newest first. */
export function WorkItemHistory({ row }: { readonly row: WorkRowView }) {
  const events = (row.record.events ?? []).toSorted(
    (left, right) => left.hoursAgo - right.hoursAgo,
  );
  return (
    <Timeline>
      {events.map((event) => (
        <Happening
          // Two notes, or two pull requests, can be of one hour.
          key={[event.kind, event.hoursAgo, event.pullRequest, event.words].join(":")}
          icon={ICON[event.kind]}
          title={workEventTitle(event)}
          facts={[
            event.by,
            timeAgo(event.hoursAgo),
            ...(event.thread
              ? [`${event.kind === "started" ? "in" : "from"} “${event.thread}”`]
              : []),
          ]}
          change={event.specLine && { ...event.specLine, why: event.words }}
          words={workEventWords(event)}
        />
      ))}
    </Timeline>
  );
}
