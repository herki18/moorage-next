import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  agentsShown,
  changeMemoryLimit,
  describeAgentMemoryRow,
  memoryLimitRows,
  memoryNotes,
  type MemoryLimitRow,
} from "@t3tools/client-runtime/state/moorage-memory";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { AgentMemoryPage } from "@t3tools/contracts/moorageMemory";
import type { TurnsPage } from "@t3tools/contracts/moorageTurns";
import { textDirection } from "@t3tools/shared/textDirection";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { type ReactNode, useState } from "react";

import { readLocalApi } from "../../localApi";
import { memoryEnvironment } from "../../state/builds";
import { useQuietThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";

function MemorySection(props: { readonly aside?: ReactNode; readonly children: ReactNode }) {
  return (
    <section className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className="text-sm font-medium text-foreground">
          <T>Memory</T>
        </h2>
        <span className="text-xs text-muted-foreground">{props.aside}</span>
      </div>
      <div className="divide-y border-t">{props.children}</div>
    </section>
  );
}

function ThreadLink(props: { readonly environmentId: EnvironmentId; readonly thread: ThreadId }) {
  const gt = useGT();
  const threadRef = scopeThreadRef(props.environmentId, props.thread);
  const title = useQuietThreadShell(threadRef)?.title.trim() || gt`a thread`;
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(threadRef)}
      dir={textDirection(title)}
      className="font-medium text-foreground hover:underline"
    >
      {title}
    </Link>
  );
}

const keyOf = (bytes: number | null) => (bytes === null ? "" : String(bytes));

function LimitRow(props: {
  readonly row: MemoryLimitRow;
  readonly canChange: boolean;
  readonly isBusy: boolean;
  readonly onSet: (bytes: number | null) => void;
}) {
  const { row, canChange } = props;
  return (
    <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
      <div className="min-w-0 flex-1 basis-64">
        <span className="block text-sm text-foreground">{row.label}</span>
        <span className="block text-xs tabular-nums text-muted-foreground">{row.facts}</span>
        {canChange && row.fixedBy !== null ? (
          <span className="block text-xs text-muted-foreground">{row.fixedBy}</span>
        ) : null}
      </div>
      {!canChange || row.fixedBy !== null ? null : (
        <div className="w-full sm:w-44">
          <Select
            value={keyOf(row.chosen.bytes)}
            disabled={props.isBusy}
            onValueChange={(value) => {
              const choice = row.choices.find(({ bytes }) => keyOf(bytes) === value);
              if (choice !== undefined && choice !== row.chosen) props.onSet(choice.bytes);
            }}
          >
            <SelectTrigger size="sm" aria-label={row.label}>
              <SelectValue>{row.chosen.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {row.choices.map(({ bytes, label }) => (
                <SelectItem key={keyOf(bytes)} value={keyOf(bytes)} hideIndicator>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      )}
    </div>
  );
}

function RunningAgents(props: {
  readonly environmentId: EnvironmentId;
  readonly each: NonNullable<AgentMemoryPage["agents"]>["each"];
}) {
  const { environmentId, each } = props;
  const m = useMessages();
  const [showsAll, setShowsAll] = useState(false);
  if (each.length === 0) return null;
  const shown = agentsShown(each, showsAll);
  return (
    <ul className="space-y-1.5 py-2.5 ps-3">
      {shown.map((row) => (
        <li key={row.id} className="flex items-baseline justify-between gap-4 text-xs">
          <span className="min-w-0 truncate">
            {row.thread === undefined ? null : (
              <>
                {row.thread === null ? (
                  <T>For no single thread</T>
                ) : (
                  <ThreadLink environmentId={environmentId} thread={row.thread} />
                )}
                {" · "}
              </>
            )}
            <span className="text-muted-foreground">{row.agent}</span>
          </span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {describeAgentMemoryRow(row, m)}
          </span>
        </li>
      ))}
      {each.length > shown.length ? (
        <li>
          <Button size="xs" variant="ghost-muted" onClick={() => setShowsAll(true)}>
            <T>Show more</T>
          </Button>
        </li>
      ) : null}
    </ul>
  );
}

/** What agents and heavy commands use, beside the limits they are held to. */
export function MemoryLimits(props: {
  readonly environmentId: EnvironmentId;
  readonly turns: TurnsPage;
}) {
  const { environmentId, turns } = props;
  const gt = useGT();
  const m = useMessages();
  const view = useAtomValue(memoryEnvironment.view(environmentId));
  const canChange = useAtomValue(memoryEnvironment.setLimit.permissionAtom(environmentId));
  const setLimit = useAtomCommand(memoryEnvironment.setLimit);
  const [busy, setBusy] = useState<MemoryLimitRow["of"] | null>(null);
  if (view.state === "needs-update") {
    return (
      <MemorySection>
        <p className="py-3 text-xs text-muted-foreground">
          <T>
            Moorage Next on that computer needs an update to show what agents use there and to
            change these limits.
          </T>
        </p>
      </MemorySection>
    );
  }
  if (view.state !== "ok") return null;
  const { page } = view;
  const notes = memoryNotes(page, m);

  const handleSet = async (of: MemoryLimitRow["of"], bytes: number | null) => {
    setBusy(of);
    const failure = await changeMemoryLimit({
      of,
      bytes,
      isReserved: page.agents?.isReserved === true,
      resolve: m,
      setLimit: (input) => setLimit({ environmentId, input }),
      confirm: async ({ title, message }) =>
        (await readLocalApi()?.dialogs.confirm(`${title}\n${message}`, {
          variant: "destructive",
        })) === true,
    });
    setBusy(null);
    if (failure !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not change the limit`,
        description: failure,
      });
    }
  };

  return (
    <MemorySection aside={canChange ? <T>A change counts at once, also for what runs</T> : null}>
      {memoryLimitRows(page, turns, m).map((row) => (
        <div key={row.of}>
          <LimitRow
            row={row}
            canChange={canChange}
            isBusy={busy !== null}
            onSet={(bytes) => void handleSet(row.of, bytes)}
          />
          {row.of === "all-agents" && page.agents !== null ? (
            <RunningAgents environmentId={environmentId} each={page.agents.each} />
          ) : null}
        </div>
      ))}
      <div className="space-y-1 py-2.5 text-xs text-muted-foreground">
        {notes.refused === null ? null : <p className="text-warning-foreground">{notes.refused}</p>}
        {page.agents === null ? (
          <p>{notes.unsupported}</p>
        ) : (
          <p>
            <T>
              When agents reach a limit, the system ends the largest program among them, and the
              agent usually goes on. Ended shows what it was. Terminals you opened count for all
              agents together. Heavy commands wait until they fit their limit instead, and none that
              runs is ended for it.
            </T>
          </p>
        )}
        {notes.reserved === null ? null : <p>{notes.reserved}</p>}
        {notes.swap === null ? null : <p className="tabular-nums">{notes.swap}</p>}
      </div>
    </MemorySection>
  );
}
