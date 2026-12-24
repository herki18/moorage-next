import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ASK_AGAIN_FOR_MS,
  type AskedTwice,
  isLineOpen,
  type LineTone,
  type PageLine,
  partsBelow,
  pressTwice,
  titleOfLine,
  toggleLine,
} from "@t3tools/client-runtime/state/moorage-lines";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import { Link } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { ChevronRightIcon, SearchIcon, XIcon } from "lucide-react";
import { Fragment, useEffect, useState, type ReactNode } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { threadTitlesAtom } from "../../state/builds";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";

const DOT: Record<LineTone, string> = {
  busy: "bg-info",
  waiting: "border-2 border-warning",
  good: "bg-success",
  bad: "bg-destructive",
  warning: "bg-warning",
  quiet: "bg-foreground/25",
};
const ALARM: Partial<Record<LineTone, string>> = {
  bad: "text-destructive-foreground",
  warning: "text-warning-foreground",
};

/** Seconds, ticking only while a time is shown that goes on. */
export function useNowSeconds(isTicking: boolean, everyMs = 1_000) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer moves the shown times on
  useEffect(() => {
    if (!isTicking) return;
    const id = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(id);
  }, [isTicking, everyMs]);
  return now / 1000;
}

export function useOpenLines() {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  return {
    isOpen: (line: PageLine) => isLineOpen(open, line),
    toggle: (line: PageLine) => setOpen((current) => toggleLine(current, line)),
  };
}

export function LineSearch(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="w-full sm:w-72">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
        <InputGroupInput
          size="sm"
          aria-label={props.label}
          placeholder={props.label}
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
        />
        {props.value === "" ? null : (
          <InputGroupAddon align="inline-end">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Clear search`}
              onClick={() => props.onChange("")}
            >
              <XIcon />
            </Button>
          </InputGroupAddon>
        )}
      </InputGroup>
    </div>
  );
}

/** Asks once in its place. Its width stays, so nothing beside it moves. */
export function AskTwiceButton(props: {
  readonly line: string;
  readonly label: string;
  readonly question: string;
  readonly name: string;
  readonly disabled: boolean;
  readonly onDo: () => void;
}) {
  const { line, question, label } = props;
  const [asked, setAsked] = useState<AskedTwice | null>(null);
  const isAsking = asked?.key === line;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer takes the question back when nobody answers it
  useEffect(() => {
    if (asked === null) return;
    const id = window.setTimeout(() => setAsked(null), ASK_AGAIN_FOR_MS);
    return () => window.clearTimeout(id);
  }, [asked]);
  const handleClick = () => {
    const now = Date.now();
    const answer = pressTwice(asked, line, now);
    if (answer === "ask") setAsked({ key: line, at: now });
    if (answer !== "do") return;
    setAsked(null);
    props.onDo();
  };
  return (
    <Button
      size="xs"
      variant={isAsking ? "destructive" : "outline"}
      disabled={props.disabled}
      aria-label={`${isAsking ? question : label} ${props.name}`}
      onKeyDown={(event) => {
        // A key that is held presses again and again.
        if (event.repeat) event.preventDefault();
      }}
      onClick={handleClick}
    >
      <span className="grid justify-items-center *:col-start-1 *:row-start-1">
        <span className={cn(isAsking && "invisible")}>{label}</span>
        <span className={cn(!isAsking && "invisible")}>{question}</span>
      </span>
    </Button>
  );
}

export interface LineColumns {
  readonly command: string;
  readonly fact: string;
  readonly started?: string;
  readonly amount: string;
  /** Where the fact needs the room, and not the command. */
  readonly isFactLong?: boolean;
}

function LineCommand({ line }: { readonly line: PageLine }) {
  return (
    <>
      {line.project === null ? null : (
        <span className="text-muted-foreground">
          <bdi>{line.project}</bdi>
          {line.program === "" ? null : " · "}
        </span>
      )}
      <span className="font-mono">{line.program}</span>
      {line.times > 1 ? <span className="text-muted-foreground"> ×{line.times}</span> : null}
    </>
  );
}

/** Where there is no room for columns: what they say, one after the other. */
function LineBelow({ line }: { readonly line: PageLine }) {
  return partsBelow(line).map((text, index) => (
    <Fragment key={text}>
      {index === 0 ? null : " · "}
      <span className={cn(line.alarm === "fact" && text === line.fact && ALARM[line.tone])}>
        {text}
      </span>
    </Fragment>
  ));
}

function LineDetails(props: { readonly line: PageLine; readonly children: ReactNode }) {
  const { line } = props;
  return (
    <div className="space-y-1.5 ps-9 pb-1 text-muted-foreground tabular-nums">
      {line.command === null ? null : (
        <p dir="ltr" className="font-mono break-all text-foreground">
          {line.command}
        </p>
      )}
      {line.details.map((detail) => (
        <p key={detail} className="break-words">
          {detail}
        </p>
      ))}
      {line.runs.length === 0 ? null : (
        <ul className="space-y-0.5">
          {line.runs.map(({ id, text }) => (
            <li key={id}>{text}</li>
          ))}
        </ul>
      )}
      {props.children}
    </div>
  );
}

/**
 * One line for each entry, and on a narrow screen two short ones. `renderActions` is for the end of
 * a line, and `renderMore` for once it is open.
 */
export function LineTable(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly columns: LineColumns;
  readonly lines: ReadonlyArray<PageLine>;
  readonly titles: ReadonlyMap<string, string>;
  readonly open: ReturnType<typeof useOpenLines>;
  readonly renderActions?: (line: PageLine, title: string) => ReactNode;
  readonly renderMore?: (line: PageLine, title: string) => ReactNode;
}) {
  const gt = useGT();
  const { columns, environmentId, open, titles, renderActions } = props;
  const isNarrow = useMediaQuery("max-md");
  const hasPlace = props.lines.some(({ place }) => place !== null);
  const hasStarted = columns.started !== undefined;
  const hasActions = renderActions !== undefined;
  const count = Number(hasPlace) + (isNarrow ? 2 : 4 + Number(hasStarted) + Number(hasActions));
  return (
    <Table className="table-fixed">
      {isNarrow ? (
        // The hidden head gives the columns no width there.
        <colgroup>
          {hasPlace ? <col className="w-8" /> : null}
          <col />
          <col className={hasActions ? "w-26" : "w-24"} />
        </colgroup>
      ) : null}
      <TableHeader className={cn(isNarrow && "sr-only")}>
        <TableRow>
          {hasPlace ? (
            <TableHead className="w-9 text-right">
              <T context="number in a line">#</T>
            </TableHead>
          ) : null}
          <TableHead>{props.name}</TableHead>
          {isNarrow ? (
            <TableHead>{columns.started ?? columns.amount}</TableHead>
          ) : (
            <>
              <TableHead className={columns.isFactLong ? "w-[16%]" : "w-[28%]"}>
                {columns.command}
              </TableHead>
              <TableHead className={columns.isFactLong ? "w-[30%]" : "w-[18%]"}>
                {columns.fact}
              </TableHead>
              {hasStarted ? (
                <TableHead className="w-32 text-right">{columns.started}</TableHead>
              ) : null}
              <TableHead className="w-24 text-right">{columns.amount}</TableHead>
              {hasActions ? (
                <TableHead className="w-28">
                  <span className="sr-only">
                    <T>Actions</T>
                  </span>
                </TableHead>
              ) : null}
            </>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {props.lines.map((line) => {
          const isOpen = open.isOpen(line);
          const title = titleOfLine(line, titles);
          const cut = isOpen ? "whitespace-normal break-words" : "truncate";
          const alarm = ALARM[line.tone];
          const actions = renderActions?.(line, title);
          return (
            <Fragment key={line.key}>
              <TableRow data-line={line.key}>
                {hasPlace ? (
                  <TableCell className="text-right align-top">
                    <span className="leading-5 text-muted-foreground tabular-nums">
                      {line.place}
                    </span>
                  </TableCell>
                ) : null}
                <TableCell className="align-top">
                  <div className="flex items-start gap-1.5">
                    <Button
                      size="icon-micro"
                      variant="ghost-muted"
                      aria-expanded={isOpen}
                      aria-label={gt`Details of ${{ name: title }}`}
                      onClick={() => open.toggle(line)}
                    >
                      <ChevronRightIcon className={cn(isOpen && "rotate-90")} />
                    </Button>
                    <span className="flex h-5 items-center">
                      <span aria-hidden className={cn("size-2 rounded-full", DOT[line.tone])} />
                      <span className="sr-only">{line.status}</span>
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className={cn("text-sm leading-5", cut)}>
                        {line.thread === null ? (
                          <span dir="auto" className="font-medium text-foreground">
                            {title}
                          </span>
                        ) : (
                          <Link
                            to="/$environmentId/$threadId"
                            params={buildThreadRouteParams(
                              scopeThreadRef(environmentId, line.thread),
                            )}
                            dir={textDirection(title)}
                            className="font-medium text-foreground hover:underline"
                          >
                            {title}
                          </Link>
                        )}
                        {line.tag === null ? null : (
                          <span className="text-muted-foreground"> {line.tag}</span>
                        )}
                      </div>
                      {isNarrow ? (
                        <div className={cn("text-muted-foreground tabular-nums", cut)}>
                          <LineBelow line={line} />
                        </div>
                      ) : null}
                    </div>
                  </div>
                </TableCell>
                {isNarrow ? (
                  <TableCell className="text-right align-top">
                    <div
                      className={cn(
                        "leading-5 whitespace-normal tabular-nums",
                        line.alarm === "amount" && alarm,
                      )}
                    >
                      {line.corner}
                    </div>
                    {/* The longest question in any language still fits. */}
                    <div className="-ms-2">{actions}</div>
                  </TableCell>
                ) : (
                  <>
                    <TableCell className="align-top">
                      <div className={cn("leading-5", cut)}>
                        <LineCommand line={line} />
                      </div>
                    </TableCell>
                    <TableCell className="align-top">
                      <div
                        className={cn(
                          "leading-5 tabular-nums",
                          cut,
                          line.alarm === "fact" ? alarm : "text-muted-foreground",
                        )}
                      >
                        {line.fact}
                      </div>
                    </TableCell>
                    {hasStarted ? (
                      <TableCell className="text-right align-top">
                        <div className="leading-5 whitespace-normal tabular-nums">
                          {line.started}
                        </div>
                      </TableCell>
                    ) : null}
                    <TableCell className="text-right align-top">
                      <div
                        className={cn(
                          "leading-5 whitespace-normal tabular-nums",
                          line.alarm === "amount" && alarm,
                        )}
                      >
                        {line.amount}
                      </div>
                    </TableCell>
                    {hasActions ? (
                      <TableCell className="text-right align-top">
                        <div className="-my-0.5">{actions}</div>
                      </TableCell>
                    ) : null}
                  </>
                )}
              </TableRow>
              {isOpen ? (
                <TableRow>
                  <TableCell colSpan={count} className="whitespace-normal">
                    <LineDetails line={line}>{props.renderMore?.(line, title)}</LineDetails>
                  </TableCell>
                </TableRow>
              ) : null}
            </Fragment>
          );
        })}
      </TableBody>
    </Table>
  );
}

export function NoMatches({ query }: { readonly query: string }) {
  return (
    <p role="status" className="border-t py-3 text-xs text-muted-foreground">
      <T>
        Nothing matches “<Var>{query}</Var>”.
      </T>
    </p>
  );
}

export function ShowMore(props: { readonly count: number; readonly onShow: () => void }) {
  return props.count <= 0 ? null : (
    <Button size="xs" variant="ghost-muted" onClick={props.onShow}>
      <T>
        Show <Var>{props.count}</Var> more
      </T>
    </Button>
  );
}

export const useThreadTitles = (environmentId: EnvironmentId, lines: ReadonlyArray<PageLine>) =>
  useAtomValue(threadTitlesAtom(environmentId, lines));
