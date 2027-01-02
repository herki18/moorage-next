/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  newestNote,
  shortNote,
  type Proof,
  type SamplePicture,
  type WorkTask,
} from "@t3tools/client-runtime/moorage-work-shapes";
import { ChevronRightIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Badge } from "~/components/ui/badge";
import { InlineButton } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { cn } from "~/lib/utils";
import { WorkText } from "../mentions/WorkText";
import type { WorkRowView } from "../products/model";
import { useProducts } from "../products/store";
import { STATUS_LOOK, type StatusKey } from "../shared/look";
import { WorkItemRow } from "../shared/WorkItemRow";
import {
  KIND_LABEL,
  findItem,
  isFinished,
  isPlanning,
  itemKey,
  itemsUnder,
  linesToAgree,
  notStarted,
  numbered,
  progressUnder,
  provedLines,
  timeAgo,
} from "./workItem";

interface ItemProps {
  readonly row: WorkRowView;
  readonly onOpen: (row: WorkRowView) => void;
}

function Section({
  title,
  count,
  children,
}: {
  readonly title: string;
  readonly count?: string | number | null;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="border-t px-4 py-4 text-sm leading-relaxed first:border-t-0 @lg/item:px-5"
    >
      <h3 className="mb-1.5 flex flex-wrap items-baseline gap-x-2 font-semibold">
        {title}
        {count ? (
          <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
        ) : null}
      </h3>
      {/* On a wide panel a line of text would otherwise be too long to read. */}
      <div className="max-w-3xl">{children}</div>
    </section>
  );
}

function Bullets({ lines }: { readonly lines: ReadonlyArray<string> }) {
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-4 marker:text-muted-foreground">
      {lines.map((line) => (
        <li key={line}>
          <WorkText>{line}</WorkText>
        </li>
      ))}
    </ul>
  );
}

function Picture({ picture }: { readonly picture: SamplePicture }) {
  return (
    <img
      src={picture.src}
      alt={picture.alt}
      className="mt-2 aspect-video w-full max-w-md rounded-md border"
    />
  );
}

/** A state by its icon, with the word for those who can't see it. */
function StateIcon({ status, word }: { readonly status: StatusKey; readonly word: string }) {
  const { icon: Icon, text } = STATUS_LOOK[status];
  return (
    <span className="flex shrink-0">
      <Icon aria-hidden className={cn("size-4", text)} />
      <span className="sr-only">{word}</span>
    </span>
  );
}

const PROOF_LABEL = {
  picture: "picture",
  test: "test",
  commit: "commit",
  "pull-request": "pull request",
} as const satisfies Record<Proof["kind"], string>;

/**
 * A promise and its proof. The button's edge reaches around the whole line, so it is easy to hit on
 * a phone, and only the items the promise names stand above it.
 */
function PromiseLine({
  text,
  proof,
  mark,
  repository,
}: {
  readonly text: string;
  readonly proof: Proof | undefined;
  /** Where a commit or pull request opens, as `github.com/owner/name`. */
  readonly repository?: string;
  /** Whether the line says that it is proved, not proved yet, or nothing at all. */
  readonly mark: "proved" | "not-yet" | "none" | null;
}) {
  const [shown, setShown] = useState(false);
  const textId = useId();
  const inPlace = proof?.kind === "picture" || proof?.kind === "test";
  const see = () => {
    if (!proof || inPlace) return setShown(!shown);
    const path = proof.kind === "commit" ? `commit/${proof.id}` : `pull/${proof.number}`;
    if (repository) window.open(`https://${repository}/${path}`, "_blank", "noopener");
  };
  return (
    <li>
      <div
        className={cn(
          "flex gap-2.5 py-1.5",
          proof &&
            "group relative -mx-2 rounded-md px-2 hover:bg-accent/50 pointer-coarse:min-h-11",
        )}
      >
        {mark === null ? null : (
          <span className="mt-0.75">
            <StateIcon
              status={mark === "proved" ? "done" : "not-started"}
              word={mark === "proved" ? "Proved: " : "Not proved: "}
            />
          </span>
        )}
        <span className="block min-w-0 flex-1 gap-x-4 @[30rem]/item:flex">
          <span
            id={textId}
            className="block min-w-0 flex-1 [overflow-wrap:anywhere] **:data-[slot=context-chip]:relative **:data-[slot=context-chip]:z-1"
          >
            <WorkText>{text}</WorkText>
          </span>
          {proof ? (
            <button
              type="button"
              aria-expanded={inPlace ? shown : undefined}
              aria-describedby={textId}
              onClick={see}
              className="block shrink-0 cursor-pointer text-left text-info-foreground underline-offset-2 outline-none group-hover:underline after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
            >
              {inPlace && shown ? "Hide" : "See"} {PROOF_LABEL[proof.kind]}
            </button>
          ) : mark === "not-yet" ? (
            <span aria-hidden className="block shrink-0 text-muted-foreground">
              Not yet
            </span>
          ) : null}
        </span>
      </div>
      {proof && shown ? (
        <div className={cn("pb-2", mark !== null && "pl-6.5")}>
          {proof.kind === "picture" ? <Picture picture={proof.picture} /> : null}
          {proof.kind === "test" ? (
            <p className="text-muted-foreground">The test “{proof.name}” passes.</p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function FinishedWhen({ row }: { readonly row: WorkRowView }) {
  const lines = row.detail?.acceptance ?? [];
  if (lines.length === 0) return null;
  const { proved, of } = provedLines(row);
  // A landing can come before anybody marked the item started. What is built for a Feature or Epic
  // lands on the items under it, so its own lines wait for nothing.
  const started = (!notStarted(row) && !isPlanning(row)) || proved > 0;
  return (
    <Section
      title={row.kind === "bug" ? "Fixed when" : "Finished when"}
      count={started ? `${proved} of ${of} proved` : null}
    >
      <ul>
        {numbered(lines.map((text) => ({ text }))).map(({ number, text }) => {
          const proof = row.record.proof?.[number];
          return (
            <PromiseLine
              key={number}
              text={text}
              proof={proof}
              mark={proof ? "proved" : started ? "not-yet" : "none"}
              repository={row.project.repository}
            />
          );
        })}
      </ul>
    </Section>
  );
}

const TASK_STATE = {
  "to-do": { status: "not-started", word: "To do" },
  "in-progress": { status: "in-progress", word: "In progress" },
  done: { status: "done", word: "Done" },
} as const satisfies Record<WorkTask["state"], { status: StatusKey; word: string }>;

/** One line that opens. A Task nobody wrote more about has nothing to open. */
function Task({ task, row }: { readonly task: WorkTask; readonly row: WorkRowView }) {
  const [open, setOpen] = useState(task.state === "in-progress");
  const { status, word } = TASK_STATE[task.state];
  const proves = task.proves === undefined ? undefined : row.detail?.acceptance[task.proves - 1];
  const facts = [
    [
      "Who",
      task.who &&
        `${task.who}${task.finishedHoursAgo === undefined ? "" : `, finished ${timeAgo(task.finishedHoursAgo)}`}`,
    ],
    [task.state === "done" ? "Proves" : "Will prove", proves],
    ["Note", task.note],
  ].filter((fact): fact is [string, string] => Boolean(fact[1]));
  const more = Boolean(task.what) || facts.length > 0;
  const line = (
    <>
      <StateIcon status={status} word={`${word}: `} />
      {open ? (
        <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{task.title}</span>
      ) : (
        <SharedTooltipTrigger
          label={task.title}
          render={<span className="min-w-0 flex-1 truncate font-medium" />}
        >
          {task.title}
        </SharedTooltipTrigger>
      )}
      {task.state === "in-progress" ? <Badge variant="warning">{word}</Badge> : null}
    </>
  );
  if (!more)
    return (
      <li className="flex min-h-10 items-center gap-2.5 rounded-lg border px-3 py-2">{line}</li>
    );
  return (
    <Collapsible open={open} onOpenChange={setOpen} render={<li />} className="rounded-lg border">
      <CollapsibleTrigger className="flex min-h-10 w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
        {line}
        <ChevronRightIcon
          aria-hidden
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90",
          )}
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-2.5 px-3 pt-0.5 pb-3 @[30rem]/item:pl-9.5">
          {task.what ? (
            <p>
              <WorkText>{task.what}</WorkText>
            </p>
          ) : null}
          {facts.length > 0 ? (
            <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
              {facts.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd>
                    <WorkText>{value}</WorkText>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

const tasksDone = (tasks: ReadonlyArray<WorkTask>) =>
  `${tasks.filter((task) => task.state === "done").length} of ${tasks.length} done`;

function Tasks({ row }: { readonly row: WorkRowView }) {
  return (
    <ul className="flex flex-col gap-2">
      {row.record.tasks?.map((task) => (
        <Task key={task.title} task={task} row={row} />
      ))}
    </ul>
  );
}

function ItemRows({
  rows,
  from,
  onOpen,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  /** The item they are listed in: only another Project's items name theirs. */
  readonly from: WorkRowView;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  return (
    <div className="-mx-4">
      {rows.map((row) => (
        <WorkItemRow
          key={itemKey(row)}
          row={row}
          showProject={row.project.slug !== from.project.slug}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

function StoriesAndBugs({ row, onOpen }: ItemProps) {
  const under = itemsUnder(row);
  const without = (row.detail?.requirements ?? []).filter(
    (_, index) => row.record.requirementLinks?.[index + 1]?.coveredBy === undefined,
  );
  if (under.length === 0) return null;
  const epic = row.kind === "epic";
  return (
    <Section title={epic ? "Features" : "Stories and Bugs"} count={progressUnder(under)}>
      <ItemRows rows={under} from={row} onOpen={onOpen} />
      {without.length > 0 ? (
        <div className="mt-2 text-muted-foreground">
          <p>Still without a {epic ? "Feature" : "Story"}:</p>
          <Bullets lines={without} />
        </div>
      ) : null}
    </Section>
  );
}

const hasTasks = ({ record }: WorkRowView) => (record.tasks?.length ?? 0) > 0;

function NewestNote({ row }: { readonly row: WorkRowView }) {
  const note = newestNote(row);
  /** The note opened whole, so that a newer one starts short again. */
  const [opened, setOpened] = useState<string | null>(null);
  const textId = useId();
  if (!note?.words) return null;
  const whole = opened === note.words;
  const short = shortNote(note.words);
  return (
    <Section title="Newest note" count={`${note.by} · ${timeAgo(note.hoursAgo)}`}>
      <p id={textId} className="[overflow-wrap:anywhere] whitespace-pre-line">
        <WorkText>{whole ? note.words : short}</WorkText>
      </p>
      {short === note.words ? null : (
        <InlineButton
          tone="muted"
          touchTarget="padded"
          className="mt-1 pointer-coarse:-ml-1.5"
          aria-expanded={whole}
          aria-controls={textId}
          onClick={() => setOpened(whole ? null : (note.words ?? null))}
        >
          {whole ? "Show less" : "Read all of it"}
        </InlineButton>
      )}
    </Section>
  );
}

const whyOf = (row: WorkRowView) => (row.kind === "bug" ? "" : (row.detail?.problem ?? ""));

/** Whether WhatFor has anything to show. Only a Bug shows who notices it and how it looks. */
const saysWhatFor = ({ kind, detail, record }: WorkRowView) =>
  Boolean(
    detail?.problem ||
    detail?.purpose ||
    record.included ||
    record.ask ||
    (kind === "bug" && (record.picture || record.affects)),
  );

/** What is wrong, what you get, and why. */
function WhatFor({ row }: { readonly row: WorkRowView }) {
  const { detail, record } = row;
  const why = whyOf(row);
  return (
    <>
      {row.kind === "bug" && (detail?.problem || record.picture || record.affects) ? (
        <Section title="What happens">
          {detail?.problem ? (
            <p>
              <WorkText>{detail.problem}</WorkText>
            </p>
          ) : null}
          {record.picture ? <Picture picture={record.picture} /> : null}
          {record.affects ? (
            <p className="mt-2 text-muted-foreground">
              Who notices: <WorkText>{record.affects}</WorkText>
            </p>
          ) : null}
        </Section>
      ) : null}
      {detail?.purpose || record.included ? (
        <Section title={row.kind === "bug" ? "What should happen" : "What you get"}>
          {detail?.purpose ? (
            <p>
              <WorkText>{detail.purpose}</WorkText>
            </p>
          ) : null}
          {record.included ? (
            <div className="mt-2">
              <Bullets lines={record.included} />
            </div>
          ) : null}
        </Section>
      ) : null}
      {record.ask || why ? (
        <Section title={record.ask ? "Why, in your words" : "Why"}>
          {record.ask ? (
            <blockquote>
              “<WorkText>{record.ask.words}</WorkText>”
              <footer className="text-muted-foreground">{record.ask.by}</footer>
            </blockquote>
          ) : null}
          {why ? (
            <p className={record.ask ? "mt-2" : undefined}>
              <WorkText>{why}</WorkText>
            </p>
          ) : null}
        </Section>
      ) : null}
    </>
  );
}

/** Where the item stands: what it has to do, what is proved, and what was said last. */
export function WorkItemOverview({
  row,
  loading,
  onOpen,
}: ItemProps & {
  /** Its text is still on the way, so nothing may say that there is none. */
  readonly loading: boolean;
}) {
  const showsTasks = hasTasks(row) && !isFinished(row);
  const showsWork =
    (row.detail?.acceptance.length ?? 0) > 0 || (isPlanning(row) && itemsUnder(row).length > 0);
  return (
    <>
      {showsWork ? null : <WhatFor row={row} />}
      {showsWork || loading || saysWhatFor(row) || showsTasks || newestNote(row) ? null : (
        <NothingWritten row={row} />
      )}
      {/* First, as many items have more lines than a screen holds. */}
      <NewestNote row={row} />
      <FinishedWhen row={row} />
      {showsTasks ? (
        <Section title="Tasks" count={tasksDone(row.record.tasks ?? [])}>
          <Tasks row={row} />
        </Section>
      ) : null}
      {isPlanning(row) ? <StoriesAndBugs row={row} onOpen={onOpen} /> : null}
    </>
  );
}

/** What the item is, in the order a person asks. */
export function WorkItemSpec({
  row,
  loading,
  onOpen,
}: ItemProps & {
  readonly loading: boolean;
}) {
  const products = useProducts();
  const { record } = row;
  const spec = record.spec ?? [];
  // The strip shows what is still to agree to, beside Accept.
  const agreed = linesToAgree(row).length > 0 ? [] : spec.filter((line) => line.agreed);
  const builders = spec.filter((line) => !line.agreed);
  const requirements = row.detail?.requirements ?? [];
  const isLater = (_: string, index: number) => record.requirementLinks?.[index + 1]?.later;
  const later = requirements.filter(isLater);
  const now = requirements.filter((line, index) => !isLater(line, index));
  // A Bug says who notices it beside what happens.
  const matters = row.kind === "bug" ? undefined : record.affects;
  const notIncluded = [
    ...(record.notIncluded ?? []),
    ...later.map((line) => `Left for later: ${line}`),
  ];
  const related = (record.related ?? []).flatMap((key) => findItem(products, key) ?? []);
  const findings = record.findings ?? [];
  const builtTasks = isFinished(row) && hasTasks(row) ? (record.tasks ?? []) : [];
  const empty =
    !saysWhatFor(row) &&
    !record.approach &&
    !matters &&
    [spec, now, notIncluded, related, findings, builtTasks].every((lines) => lines.length === 0);
  if (empty) return loading ? null : <NothingWritten row={row} />;
  return (
    <>
      <WhatFor row={row} />
      {matters ? (
        <Section title="Who it matters to">
          <p>
            <WorkText>{matters}</WorkText>
          </p>
        </Section>
      ) : null}
      {now.length > 0 ? (
        <Section title="What it must do" count={now.length}>
          <Bullets lines={now} />
        </Section>
      ) : null}
      {agreed.length > 0 ? (
        <Section title="Rules you agreed to" count={agreed.length}>
          <ul>
            {agreed.map((line) => (
              <PromiseLine key={line.text} text={line.text} proof={line.proof} mark={null} />
            ))}
          </ul>
        </Section>
      ) : null}
      {builders.length > 0 ? (
        <Section title="Rules for the builder" count={builders.length}>
          <ul>
            {builders.map((line) => (
              <PromiseLine key={line.text} text={line.text} proof={line.proof} mark={null} />
            ))}
          </ul>
        </Section>
      ) : null}
      {record.approach ? (
        <Section title={row.kind === "bug" ? "How it is fixed" : "How it is built"}>
          <p>
            <WorkText>{record.approach}</WorkText>
          </p>
        </Section>
      ) : null}
      {builtTasks.length > 0 ? (
        <Section title="Tasks" count={tasksDone(builtTasks)}>
          <Tasks row={row} />
        </Section>
      ) : null}
      {notIncluded.length > 0 ? (
        <Section title="Not included" count={notIncluded.length}>
          <Bullets lines={notIncluded} />
        </Section>
      ) : null}
      {related.length > 0 ? (
        <Section title="Related" count={related.length}>
          <ItemRows rows={related} from={row} onOpen={onOpen} />
        </Section>
      ) : null}
      {findings.length > 0 ? (
        <Section title="Findings" count={findings.length}>
          <Bullets lines={findings} />
        </Section>
      ) : null}
    </>
  );
}

function NothingWritten({ row }: { readonly row: WorkRowView }) {
  return (
    <p className="px-4 py-4 text-sm text-muted-foreground @lg/item:px-5">
      Nothing is written about this {KIND_LABEL[row.kind]} yet.
    </p>
  );
}
