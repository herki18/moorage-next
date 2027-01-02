import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { collectDelegations } from "@t3tools/client-runtime/moorage-delegation";
import { delegationResults } from "@t3tools/client-runtime/moorage-delegation-runs";
import {
  type DelegationLine,
  delegationLines,
  delegationNames,
} from "@t3tools/client-runtime/moorage-delegation-text";
import { useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, CircleDashedIcon, CirclePauseIcon, XIcon } from "lucide-react";
import { use, useState } from "react";

import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { InlineButton } from "../../components/ui/button";
import { useComposerHandleContext } from "../../composerHandleContext";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { useDescendantSubagentShells, useQuietThreadProjection } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { AccountName } from "./AccountName";

type Message = Pick<Parameters<typeof delegationResults>[0]["message"], "text" | "createdAt"> & {
  readonly id: string;
  readonly runId?: string | null | undefined;
};

/** Under a message that hands work over: what was asked for, and what really runs. */
export function DelegationRuns({ message }: { readonly message: Message }) {
  const { threadRef } = use(TimelineRowCtx);
  if (!threadRef || collectDelegations(message.text).length === 0) return null;
  return <Lines message={message} threadRef={threadRef} />;
}

function Lines(props: { readonly message: Message; readonly threadRef: ScopedThreadRef }) {
  const { message, threadRef } = props;
  const m = useMessages();
  const thread = useQuietThreadProjection(threadRef);
  const children = useDescendantSubagentShells(threadRef);
  const config = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  if (!thread || !config) return null;
  const entries = brandProviderInstanceEntries(
    deriveProviderInstanceEntries(config.providers),
    config.settings,
  );
  const names = delegationNames(
    config.providers,
    ({ instanceId }) =>
      entries.find((entry) => entry.instanceId === instanceId)?.displayName ?? instanceId,
  );
  const results = delegationResults({
    message,
    runs: thread.projection.runs,
    messages: thread.projection.messages,
    subagents: thread.projection.subagents,
    turnItems: thread.projection.turnItems,
    anyDriver: names.anyDriver,
    isOutOfLimit: (childThreadId) =>
      children.find(({ id }) => id === childThreadId)?.lastErrorClass === "usage_limit",
  });
  const limits = { presentations, environmentId: threadRef.environmentId, now, children };
  const lines = results ? delegationLines(results, names, limits, m) : [];
  if (lines.length === 0) return null;
  return (
    <div className="flex w-full max-w-[80%] flex-col items-end gap-1 pe-1 text-xs text-muted-foreground max-sm:max-w-full">
      {lines.map((line) => (
        <Line key={line.at} line={line} />
      ))}
    </div>
  );
}

function Line({ line }: { readonly line: DelegationLine }) {
  const composer = useComposerHandleContext();
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <div className="flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-0.5 [--inline-button-text-align:end] [--inline-button-white-space:normal]">
        {line.helpers.length > 0 ? (
          <InlineButton
            tone="muted"
            className="max-w-full shrink"
            aria-expanded={expanded}
            data-scroll-anchor-ignore
            onClick={() => setExpanded((value) => !value)}
          >
            {line.summary}
            <ChevronDownIcon
              aria-hidden
              className={cn("ms-1 inline size-3", expanded && "rotate-180")}
            />
          </InlineButton>
        ) : (
          <span>{line.summary}</span>
        )}
        {line.warnings.map(({ text, action }) => (
          <span
            key={text}
            className="inline-flex flex-wrap items-center gap-x-2 text-warning-foreground"
          >
            {text}
            {action ? (
              <InlineButton
                onClick={() =>
                  composer?.current?.insertTextAtEnd(action.draft, { ensureLeadingBoundary: true })
                }
              >
                {action.label}
              </InlineButton>
            ) : null}
          </span>
        ))}
      </div>
      {expanded ? (
        <ul className="flex w-full flex-col">
          {line.helpers.map((helper) => (
            <Helper key={helper.id} helper={helper} />
          ))}
        </ul>
      ) : null}
    </>
  );
}

const STATE_ICONS = {
  working: { Icon: CircleDashedIcon, className: "" },
  done: { Icon: CheckIcon, className: "text-success-foreground" },
  stopped: { Icon: XIcon, className: "" },
  "out-of-limit": { Icon: CirclePauseIcon, className: "text-warning-foreground" },
} as const;

function Helper({ helper }: { readonly helper: DelegationLine["helpers"][number] }) {
  const { onOpenThread } = use(TimelineRowCtx);
  const { childThreadId } = helper;
  const { Icon, className: iconClassName } = STATE_ICONS[helper.state];
  const content = (
    <>
      <Icon
        role="img"
        aria-label={helper.stateLabel}
        className={cn("size-3.5 shrink-0", iconClassName)}
      />
      <span className="min-w-0 shrink-[99999] truncate text-foreground" dir="auto">
        {helper.title}
      </span>
      <AccountName name={helper.account} className="ms-auto" />
    </>
  );
  const className = "flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-start";
  return (
    <li>
      {childThreadId === null ? (
        <div className={className}>{content}</div>
      ) : (
        <button
          type="button"
          className={cn(
            className,
            "cursor-pointer hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset pointer-coarse:min-h-11",
          )}
          onClick={() => onOpenThread(childThreadId)}
        >
          {content}
        </button>
      )}
    </li>
  );
}
