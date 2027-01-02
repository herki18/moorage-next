/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import {
  artifactCitationId,
  artifactCommentsMessage,
} from "@t3tools/client-runtime/moorage-artifact-message";
import { repositoryKey } from "@t3tools/client-runtime/moorage-repositories";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MoorageArtifact } from "@t3tools/contracts/moorageArtifacts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  Code2Icon,
  DownloadIcon,
  EllipsisIcon,
  EyeIcon,
  Link2Icon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PencilIcon,
  Trash2Icon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, use, useRef, useState, type ReactNode } from "react";

import { AssistantSelectionToolbar } from "~/components/chat/AssistantSelectionToolbar";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import { cn } from "~/lib/utils";
import type { OpenMode } from "../panel/openMode";
import { BackButton, OpenAs } from "../panel/PanelHeader";
import { WorkItemWhere } from "../panel/WorkItemWhere";
import { useProducts } from "../products/store";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactComments, CommentButton, CommentSpots, useCommentDraft } from "./ArtifactComments";
import { ArtifactFind } from "./ArtifactFind";
import { ArtifactShare, shareLabel, useMayShareArtifact } from "./ArtifactShare";
import { ArtifactCompare, ArtifactVersionMenu } from "./ArtifactVersions";
import { bringBack, remove } from "./change";
import { useMayChangeArtifacts } from "./data";
import { readFile, saveFile } from "./files";
import {
  isDrawnPage,
  isPicture,
  isSendable,
  labelOf,
  NEW_NOTE,
  sizeOf,
  type Artifact,
  type Kind,
} from "./kinds";
import { useNoteDraft } from "./noteDraft";
import { SnapFixedButton, SnapState } from "./SnapState";
import type { CitedWords } from "./thread/citedWords";
import { sendArtifact } from "./thread/pendingArtifacts";
import { ThreadSelectionContext } from "./thread/selectionContext";
import { useMakerName } from "./useMakerName";

// T3 Code's viewers, its drawing tools and its editor load only when something is opened.
const ArtifactContent = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./ArtifactContent").then((module) => ({ default: module.ArtifactContent })),
  ),
);
const NoteEditor = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./NoteEditor").then((module) => ({ default: module.NoteEditor })),
  ),
);
const SnapDialog = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./SnapDialog").then((module) => ({ default: module.SnapDialog })),
  ),
);
const SendToThread = lazy(() =>
  trackRequiredChunkLoad(() =>
    import("./thread/SendToThread").then((module) => ({ default: module.SendToThread })),
  ),
);

/** What is good to know about a kind, after everything else. */
const ABOUT: Partial<Record<Kind, string>> = {
  note: "Agents don't see this note by themselves.",
  website: "It runs on its own, apart from your sign-in and Moorage Next's data.",
};

interface NoteTitleProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
}

/** A note's name is written right where it stands. */
function NoteTitle({ environmentId, artifact }: NoteTitleProps) {
  const {
    draft,
    state: { title },
  } = useNoteDraft(environmentId, artifact);
  return (
    <input
      aria-label="Name of the note"
      placeholder="Name of the note"
      maxLength={255}
      autoFocus={title === NEW_NOTE}
      onFocus={(event) => {
        if (title === NEW_NOTE) event.target.select();
      }}
      value={title}
      onChange={(event) => draft.write({ title: event.target.value })}
      onBlur={() => {
        if (title.trim() === "") draft.write({ title: NEW_NOTE });
      }}
      className="w-full min-w-0 rounded-sm bg-transparent text-xl leading-snug font-semibold outline-none placeholder:text-placeholder focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    />
  );
}

/** The thread it was made in. One that was deleted is named, and leads nowhere. */
function useThreadPlace(environmentId: EnvironmentId, { thread }: Artifact) {
  const navigate = useNavigate();
  if (thread === null) return [];
  const { id: threadId, title, exists } = thread;
  return [
    {
      key: "thread",
      icon: MessageSquareIcon,
      label: "Thread",
      title: title ?? (exists ? "A thread" : "A thread that was deleted"),
      ...(exists
        ? {
            onOpen: () =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId, threadId },
              }),
          }
        : title === null
          ? {}
          : { aside: <span className="text-muted-foreground">Deleted</span> }),
    },
  ];
}

/** The name of the Project whose repository it belongs to. */
function useProjectName({ repositoryKey: key }: Artifact) {
  const projects = useProducts().flatMap((product) => product.projects);
  return key === null
    ? ""
    : (projects.find((project) => repositoryKey(project.repository) === key)?.name ?? "");
}

/** Words can be commented on away from any thread too, where nothing cites them. */
const NO_THREAD = scopeThreadRef(EnvironmentId.make("none"), ThreadId.make("none"));

const part = (value: number) => Math.min(1, Math.max(0, value));

const PLAYED = /^(audio|video)\//;

/** Whether it scrolls by itself, so it takes the height there is. */
const fills = (artifact: MoorageArtifact, source: boolean) =>
  artifact.kind !== "note" &&
  !isPicture(artifact) &&
  !PLAYED.test(artifact.file?.mimeType ?? "") &&
  (source || !isDrawnPage(artifact));

/** What waits for the person, which only a Snap and something in the bin have. */
function Waiting({
  environmentId,
  artifact,
  mayChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly mayChange: boolean;
}) {
  const inBin = artifact.removedAt !== null;
  // Undefined on a server from before Snaps could be fixed.
  const fixed = artifact.kind === "snap" ? artifact.fixed : undefined;
  if (!inBin && fixed === undefined) return null;
  return (
    <section
      aria-label="What happens now"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-muted px-4 py-2"
    >
      {inBin ? null : <SnapState artifact={artifact} />}
      <p className="min-w-0 flex-[1_1_12rem] text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {inBin
          ? "It is in the bin."
          : fixed
            ? fixed.what || "Nobody said what fixed it."
            : "It waits for a fix."}
      </p>
      {!mayChange ? null : inBin ? (
        <Button size="sm" variant="outline" onClick={() => void bringBack(environmentId, artifact)}>
          <Undo2Icon />
          Bring back
        </Button>
      ) : fixed !== undefined ? (
        <SnapFixedButton environmentId={environmentId} artifact={artifact} fixed={fixed} />
      ) : null}
    </section>
  );
}

/**
 * One artifact, the same wherever it stands: beside a list, over it, in a window, or in a thread's
 * right panel. Its host decides what each size means there.
 */
export function ArtifactView({
  environmentId,
  artifact,
  threadRef,
  list,
  of,
  mode = null,
  covers = false,
  onMode = () => undefined,
  onMove,
  onClose,
  listToggle,
  find,
  cited,
  onCitedClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  /** The thread whose side panel it stands in, where its tab closes it. */
  readonly threadRef?: ScopedThreadRef;
  /** The list it was opened from, as the person sees it: the arrows walk this. */
  readonly list: ReadonlyArray<Artifact>;
  /** How long the whole list is, also where only its first part was read. */
  readonly of: number;
  /** Null where there is no room for another size. */
  readonly mode?: OpenMode | null;
  /** It stands in the place of the list, so its way out is back to it. */
  readonly covers?: boolean;
  readonly onMode?: (mode: OpenMode) => void;
  readonly onMove: (artifact: Pick<Artifact, "number"> & { readonly title?: string }) => void;
  readonly onClose: () => void;
  /** Shows and hides the list on its left. With a list, nothing else walks it. */
  readonly listToggle?: ReactNode;
  /** The words a search found in it. */
  readonly find?: string | undefined;
  /** The words of it that a citation was clicked for. They come before those of a search. */
  readonly cited?: CitedWords | null;
  readonly onCitedClose?: () => void;
}) {
  const { number, kind, title, file, facts, removedAt } = artifact;
  const inBin = removedAt !== null;
  // A Snap is named after its words, unless somebody gave it a name of its own.
  const words = artifact.words === title ? "" : artifact.words;
  const navigate = useNavigate();
  const project = useProjectName(artifact);
  const places = useThreadPlace(environmentId, artifact);
  const by = useMakerName(environmentId, artifact);
  const mayChange = useMayChangeArtifacts(environmentId);
  const mayShare = useMayShareArtifact(environmentId, artifact);
  const beside = use(ThreadSelectionContext);
  // The picture is read when its drawing tools are asked for; the dialog waits for it.
  const [drawing, setDrawing] = useState<Promise<globalThis.File | null> | null>(null);
  const [sending, setSending] = useState<{ readonly words?: string } | null>(null);
  const [sharing, setSharing] = useState(false);
  const [source, setSource] = useState(false);
  const [compared, setCompared] = useState<number | null>(null);
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const commentDraft = useCommentDraft();
  // An earlier version stands where its newest one does in the list.
  const index = list.findIndex(
    (entry) =>
      entry.number === number ||
      artifact.versions?.some((version) => version.number === entry.number),
  );
  const previous = list[index - 1];
  const next = index < 0 ? undefined : list[index + 1];
  const name = `${labelOf(artifact)} ${number}`;
  const writable = kind === "note" && !inBin && mayChange;
  const drawn = isDrawnPage(artifact);

  const citationOf =
    threadRef && beside
      ? (text: string) => htmlRenderCitation(threadRef, artifactCitationId(number), text)
      : undefined;
  const ask = threadRef && beside?.askInSideChat;
  const mayComment = artifact.comments !== undefined && mayChange && !inBin;

  const sendComments = () => {
    const { thread } = artifact;
    const target =
      threadRef ?? (thread?.exists ? scopeThreadRef(environmentId, thread.id) : undefined);
    const toItsMaker = target !== undefined && target.threadId === thread?.id;
    const message = artifactCommentsMessage(artifact, toItsMaker);
    if (message === null) return;
    if (target === undefined) return setSending({ words: message });
    const key = scopedThreadKey(target);
    // Another thread's agent can't open it by its number, so the file goes along.
    if (!toItsMaker && isSendable(artifact)) sendArtifact(key, { environmentId, number, title });
    sendArtifact(key, { words: message });
    if (threadRef === undefined)
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
      });
  };

  const menu = [
    ...(mayShare
      ? [{ icon: Link2Icon, label: shareLabel(artifact), run: () => setSharing(true) }]
      : []),
    ...(!inBin && isSendable(artifact)
      ? [{ icon: MessageSquarePlusIcon, label: "Send to a thread", run: () => setSending({}) }]
      : []),
    // Every other kind opens in a viewer that has its own button for this.
    ...(file && (drawn || isPicture(artifact))
      ? [
          {
            icon: DownloadIcon,
            label: "Save file",
            run: () => void saveFile({ environmentId, artifact }),
          },
        ]
      : []),
    ...(drawn
      ? [
          {
            icon: source ? EyeIcon : Code2Icon,
            label: source ? "Show the page" : "Show how it is written",
            run: () => setSource(!source),
          },
        ]
      : []),
    ...(mayChange && !inBin && file && isPicture(artifact)
      ? [
          {
            icon: PencilIcon,
            label: kind === "snap" ? "Change it" : "Draw on it",
            run: () => setDrawing(readFile({ environmentId, artifact })),
          },
        ]
      : []),
    ...(mayChange && !inBin
      ? [
          {
            icon: Trash2Icon,
            label: "Remove",
            run: () => void remove(environmentId, artifact).then((removed) => removed && onClose()),
          },
        ]
      : []),
  ];

  return (
    <article aria-label={name} className="@container/item h-full min-h-0 bg-background">
      <div className="mx-auto flex h-full max-w-5xl flex-col @min-[64.5rem]/item:border-x">
        {/* On a phone the name has a row of its own above the buttons. */}
        <div className="flex min-h-11 shrink-0 items-center justify-end gap-0.5 border-b pr-2 pl-4 @max-md/item:flex-wrap @max-md/item:py-1">
          {covers && !listToggle ? <BackButton onClick={onClose} /> : null}
          {listToggle}
          <SharedTooltipTrigger
            label={title}
            render={
              <h2
                dir="auto"
                className="line-clamp-2 min-w-0 flex-1 text-sm leading-tight font-semibold @max-md/item:basis-[calc(100%-3rem)]"
              />
            }
          >
            {writable ? name : title}
          </SharedTooltipTrigger>
          <ArtifactVersionMenu
            artifact={artifact}
            onOpen={(version) => onMove({ number: version.number, title: version.title ?? title })}
            onCompare={setCompared}
          />
          {index < 0 || of < 2 || listToggle ? null : (
            <>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Previous artifact"
                disabled={!previous}
                onClick={previous && (() => onMove(previous))}
              >
                <ArrowUpIcon />
              </Button>
              <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums @max-xl/item:sr-only">
                {index + 1} of {of}
              </span>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Next artifact"
                disabled={!next}
                onClick={next && (() => onMove(next))}
              >
                <ArrowDownIcon />
              </Button>
            </>
          )}
          {mayComment && compared === null ? (
            <CommentButton artifact={artifact} draft={commentDraft} />
          ) : null}
          <div ref={setBar} className="flex shrink-0 items-center empty:hidden" />
          {mode === null ? null : <OpenAs mode={mode} onMode={onMode} />}
          {menu.length === 0 ? null : (
            <Menu>
              <MenuTrigger
                ref={more}
                render={<Button size="icon-sm" variant="ghost" />}
                aria-label="More"
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {menu.map(({ icon: Icon, label, run }) => (
                  <MenuItem key={label} onClick={run}>
                    <Icon />
                    {label}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
          {covers || threadRef !== undefined ? null : (
            <Button size="icon-sm" variant="ghost" aria-label="Close artifact" onClick={onClose}>
              <XIcon />
            </Button>
          )}
        </div>
        <Waiting environmentId={environmentId} artifact={artifact} mayChange={mayChange} />
        {compared !== null ? null : cited ? (
          <ArtifactFind
            key={cited.click}
            words={cited.text}
            cited
            scroller={scroller}
            onClose={onCitedClose}
          />
        ) : find ? (
          <ArtifactFind key={find} words={find} scroller={scroller} />
        ) : null}
        <div
          ref={setScroller}
          data-assistant-citation-viewport="true"
          className="scrollbar-gutter-stable flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
        >
          {compared !== null ? (
            <ArtifactCompare
              environmentId={environmentId}
              artifact={artifact}
              other={compared}
              onCompare={setCompared}
              onEscape={onClose}
            />
          ) : (
            <section
              aria-label={labelOf(artifact)}
              data-artifact-content
              data-assistant-citation-source={artifactCitationId(number)}
              {...(threadRef && {
                "data-assistant-citation-environment": threadRef.environmentId,
                "data-assistant-citation-thread": threadRef.threadId,
              })}
              className={cn(
                "shrink-0",
                // The end of it stays in sight, so the details below are found.
                fills(artifact, source) && "h-[calc(100%-2.5rem)] min-h-80",
                drawn && !source && "px-2 py-1",
                kind === "note" && "px-4 py-4 @lg/item:px-5",
              )}
            >
              {writable ? <NoteTitle environmentId={environmentId} artifact={artifact} /> : null}
              <Suspense fallback={<div className="h-64" />}>
                {kind === "note" ? (
                  <NoteEditor
                    environmentId={environmentId}
                    artifact={artifact}
                    readOnly={!writable}
                  />
                ) : (
                  <ArtifactContent
                    key={`${number}:${file?.name}`}
                    environmentId={environmentId}
                    artifact={artifact}
                    list={list}
                    bar={bar}
                    source={source}
                    threadRef={threadRef}
                    onCite={
                      citationOf && ((text, anchor) => beside!.cite(citationOf(text), anchor))
                    }
                    onAskInSideChat={
                      citationOf && ask ? (text) => ask(citationOf(text)) : undefined
                    }
                    onComment={
                      mayComment
                        ? (quote, { x, y, width }) =>
                            commentDraft.change({
                              quote,
                              spot: { x: part(x), y: part(y) },
                              spotWidth: width,
                              placing: false,
                              unfolded: false,
                            })
                        : undefined
                    }
                    onEscape={onClose}
                    spots={
                      artifact.comments === undefined ? undefined : (
                        <CommentSpots
                          environmentId={environmentId}
                          artifact={artifact}
                          draft={commentDraft}
                        />
                      )
                    }
                  />
                )}
              </Suspense>
            </section>
          )}
          <footer className="flex flex-col gap-3 border-t px-4 py-3">
            <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{name}</span>
              {project ? <span>{project}</span> : null}
              <span>By {by === "You" ? "you" : by}</span>
              <span className="first-letter:uppercase">
                <ArtifactAge at={artifact.madeAt} full />
              </span>
              <span>{sizeOf(artifact)}</span>
              {ABOUT[kind] && !inBin ? <span className="basis-full">{ABOUT[kind]}</span> : null}
            </p>
            {words || facts.length > 0 ? (
              <dl className="grid grid-cols-[5.75rem_1fr] gap-y-2 text-sm">
                {[...(words ? [[by, words] as const] : []), ...facts].map(([label, value]) => (
                  <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="[overflow-wrap:anywhere]">{value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {places.length > 0 ? <WorkItemWhere places={places} /> : null}
          </footer>
        </div>
        {compared === null ? (
          <ArtifactComments
            environmentId={environmentId}
            artifact={artifact}
            draft={commentDraft}
            send={{
              label: threadRef
                ? "Send to this thread"
                : artifact.thread?.exists
                  ? "Send to its thread"
                  : "Send to a thread",
              onSend: sendComments,
            }}
          />
        ) : null}
      </div>
      {/* Words in a frame come through the page itself; these are the ones the app draws. */}
      <AssistantSelectionToolbar
        viewport={scroller}
        isWorking={false}
        threadRef={threadRef ?? NO_THREAD}
        {...(threadRef && beside ? { onCite: beside.cite } : {})}
        {...(ask ? { onAskInSideChat: ask } : {})}
        onComment={
          mayComment
            ? (quote) => commentDraft.change({ quote, spot: null, placing: false, unfolded: true })
            : undefined
        }
      />
      {sharing && mayShare ? (
        <ArtifactShare
          environmentId={environmentId}
          artifact={artifact}
          anchor={more}
          onClose={() => setSharing(false)}
        />
      ) : null}
      {sending ? (
        <Suspense>
          <SendToThread
            sent={{ environmentId, artifact }}
            words={sending.words}
            onClose={() => setSending(null)}
          />
        </Suspense>
      ) : null}
      {drawing ? (
        <Suspense>
          <SnapDialog
            environmentId={environmentId}
            from={{ artifact, picture: drawing }}
            onClose={() => setDrawing(null)}
            onSaved={(saved) => {
              setDrawing(null);
              if (saved !== number) onMove({ number: saved });
            }}
          />
        </Suspense>
      ) : null}
    </article>
  );
}
