/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { openComments } from "@t3tools/client-runtime/moorage-artifact-message";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH,
  type MoorageArtifact,
  type MoorageArtifactComment,
  type MoorageArtifactSpot,
} from "@t3tools/contracts/moorageArtifacts";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  MessageSquarePlusIcon,
  MessageSquareShareIcon,
  Undo2Icon,
} from "lucide-react";
import { createContext, useContext, useRef, useState, type MouseEvent, type Ref } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup } from "~/components/ui/popover";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { ArtifactAge } from "./ArtifactAge";
import { reasonOf, run } from "./change";
import { artifactsEnvironment, useMayChangeArtifacts } from "./data";
import { isDrawnPage } from "./kinds";
import { useMakerName } from "./useMakerName";

interface DraftState {
  /** The comment being written. */
  readonly text: string;
  /** Whether the comments under the artifact are unfolded. */
  readonly unfolded: boolean;
  readonly placing: boolean;
  readonly spot: MoorageArtifactSpot | null;
  /** How wide a page was where the spot was placed; null on a picture. */
  readonly spotWidth: number | null;
  /** The words it is about. */
  readonly quote: string | null;
  /** How wide the page is shown now; null on a picture. */
  readonly frameWidth: number | null;
}

/** What is being written, and where it is pinned. */
export interface CommentDraft extends DraftState {
  readonly change: (next: Partial<DraftState>) => void;
}

const NO_DRAFT: DraftState = {
  text: "",
  unfolded: false,
  placing: false,
  spot: null,
  spotWidth: null,
  quote: null,
  frameWidth: null,
};

/** What a comment is about, all of it again. */
const ALL_OF_IT = { spot: null, spotWidth: null, quote: null } as const;

/** One artifact's draft; its view is keyed by number, so another artifact starts its own. */
export function useCommentDraft(): CommentDraft {
  const [state, setState] = useState(NO_DRAFT);
  return {
    ...state,
    // Called from a resize observer too, which may hold an older render's draft.
    change: (next) =>
      setState((before) =>
        Object.entries(next).every(([key, value]) => before[key as keyof DraftState] === value)
          ? before
          : { ...before, ...next },
      ),
  };
}

/** A comment can be pinned where the artifact is drawn on screen. */
const takesSpots = (artifact: MoorageArtifact) =>
  artifact.kind === "picture" || artifact.kind === "snap" || isDrawnPage(artifact);

/** A page wider or narrower than this by more reflows, and a pin may point elsewhere. */
const WIDTH_SLACK = 8;

/** The width a pin was placed at, when the page is shown at another one now. */
const otherWidthOf = (comment: MoorageArtifactComment, width: number | null) =>
  comment.spotWidth !== undefined &&
  width !== null &&
  Math.abs(comment.spotWidth - width) > WIDTH_SLACK
    ? comment.spotWidth
    : null;

const clamp = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 10_000) / 10_000;

function Pin({
  label,
  spot,
  title,
  draft = false,
  elsewhere = false,
  ref,
}: {
  readonly ref?: Ref<HTMLSpanElement>;
  readonly label: string;
  readonly spot: MoorageArtifactSpot;
  readonly title: string;
  readonly draft?: boolean;
  /** Placed while the page had another width. */
  readonly elsewhere?: boolean;
}) {
  return (
    <span
      ref={ref}
      role="img"
      aria-label={title}
      style={{ left: `${spot.x * 100}%`, top: `${spot.y * 100}%` }}
      className={cn(
        "pointer-events-auto absolute flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-background text-3xs font-semibold shadow-sm",
        draft
          ? "bg-background text-foreground ring-2 ring-primary"
          : elsewhere
            ? "border-dashed border-primary bg-background text-primary"
            : "bg-primary text-primary-foreground",
      )}
    >
      {label}
    </span>
  );
}

/** The width a page is always laid out at, whatever the room, so its pins never move. */
export const OwnPageWidth = createContext<number | undefined>(undefined);

/** The words of the artifact that a comment is about. */
const Quote = ({ children }: { readonly children: string }) => (
  <blockquote
    dir="auto"
    className="my-0.5 line-clamp-3 border-l-2 pl-2 text-sm text-muted-foreground [overflow-wrap:anywhere]"
  >
    {children}
  </blockquote>
);

/** Writes a comment: where the person clicked, or under the artifact for all of it. */
function CommentForm({
  environmentId,
  artifact,
  draft,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly draft: CommentDraft;
  readonly onCancel?: () => void;
}) {
  const [sending, setSending] = useState(false);
  const { text, spot, spotWidth, quote, placing } = draft;
  const about = spot !== null || quote !== null;
  const empty = text.trim() === "";
  const send = async () => {
    setSending(true);
    const result = await run(artifactsEnvironment.addComment, {
      environmentId,
      input: {
        number: artifact.number,
        text: text.trim(),
        ...(spot === null ? {} : { spot }),
        ...(spot === null || spotWidth === null ? {} : { spotWidth }),
        ...(quote === null ? {} : { quote }),
      },
    });
    setSending(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: "The comment was not added",
        description: reasonOf(squashAtomCommandFailure(result)),
      });
      return;
    }
    draft.change({ ...ALL_OF_IT, text: "", placing: false });
  };
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!empty && !sending) void send();
      }}
    >
      {quote === null ? null : <Quote>{quote}</Quote>}
      <Textarea
        // Another selection is another comment to write, so it takes the focus again.
        key={quote}
        autoFocus={about}
        aria-label={
          quote !== null
            ? "Comment on these words"
            : spot !== null
              ? "Comment on this spot"
              : "Comment on all of it"
        }
        placeholder={
          quote !== null
            ? "Comment on these words"
            : spot !== null
              ? "Comment on this spot"
              : placing
                ? "Click a spot above, or comment on all of it"
                : "Comment on all of it"
        }
        maxLength={MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH}
        value={text}
        onChange={(event) => draft.change({ text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {onCancel === undefined && empty ? null : (
        <div className="flex justify-end gap-2">
          {onCancel ? (
            <Button type="button" size="sm" variant="ghost-muted" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          <Button type="submit" size="sm" variant="outline" disabled={empty || sending}>
            Comment
          </Button>
        </div>
      )}
    </form>
  );
}

/** The pins over a picture or a page; while a spot is chosen, a click there chooses it. */
export function CommentSpots({
  environmentId,
  artifact,
  draft,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly draft: CommentDraft;
}) {
  const draftPin = useRef<HTMLSpanElement>(null);
  const page = isDrawnPage(artifact);
  const ownWidth = useContext(OwnPageWidth);
  const choose = (event: MouseEvent<HTMLDivElement>) => {
    // The picture under it opens large on a click; this click is for the spot.
    event.preventDefault();
    event.stopPropagation();
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    draft.change({
      placing: false,
      // The comment is written at the spot, so the page gets its room back.
      unfolded: false,
      spot: {
        x: clamp((event.clientX - box.left) / box.width),
        y: clamp((event.clientY - box.top) / box.height),
      },
      spotWidth: page ? (ownWidth ?? Math.round(box.width)) : null,
      quote: null,
    });
  };
  const cancel = () => draft.change(ALL_OF_IT);
  return (
    <div
      ref={(node) => {
        // A page reflows with its width; a picture keeps its spots where they are.
        if (node === null || !page) return;
        const measure = () =>
          draft.change({ frameWidth: ownWidth ?? Math.round(node.clientWidth) });
        measure();
        return observeResize(node, measure);
      }}
      aria-hidden={!draft.placing}
      onClick={draft.placing ? choose : undefined}
      className={cn(
        "absolute inset-0",
        draft.placing
          ? "cursor-crosshair bg-primary/5 ring-2 ring-primary ring-inset"
          : "pointer-events-none",
      )}
    >
      {openComments(artifact).map((comment, index) => {
        if (comment.spot === null) return null;
        const placedAt = otherWidthOf(comment, draft.frameWidth);
        return (
          <Pin
            key={comment.id}
            label={String(index + 1)}
            spot={comment.spot}
            title={placedAt === null ? comment.text : `${comment.text}, placed at another width`}
            elsewhere={placedAt !== null}
          />
        );
      })}
      {draft.spot ? (
        <>
          <Pin ref={draftPin} label="+" spot={draft.spot} title="Your comment" draft />
          <Popover
            open
            onOpenChange={(open, { reason }) => {
              // A click beside it must not take away what is already written.
              if (!open && (reason !== "outside-press" || draft.text.trim() === "")) cancel();
            }}
          >
            <PopoverPopup
              anchor={draftPin}
              align="start"
              sideOffset={8}
              width="md"
              padding="compact"
              aria-label="Comment on this spot"
              // React passes a click in here on to the picture, which would open large.
              onClick={(event) => event.stopPropagation()}
            >
              <CommentForm
                environmentId={environmentId}
                artifact={artifact}
                draft={draft}
                onCancel={cancel}
              />
            </PopoverPopup>
          </Popover>
        </>
      ) : null}
    </div>
  );
}

function CommentRow({
  environmentId,
  comment,
  place,
  placedAt,
  mayChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly comment: MoorageArtifactComment;
  /** Its number among the open ones, which its pin shows too; null once it is resolved. */
  readonly place: number | null;
  /** The width its pin was placed at, when the page is shown at another one. */
  readonly placedAt: number | null;
  readonly mayChange: boolean;
}) {
  const by = useMakerName(environmentId, comment);
  const resolved = comment.resolvedAt !== null;
  const resolve = async () => {
    const result = await run(artifactsEnvironment.resolveComment, {
      environmentId,
      input: { id: comment.id, resolved: !resolved },
    });
    if (result._tag === "Failure")
      toastManager.add({
        type: "error",
        title: resolved ? "The comment was not opened again" : "The comment was not resolved",
        description: reasonOf(squashAtomCommandFailure(result)),
      });
  };
  return (
    <li className={cn("flex gap-2.5 py-2.5", resolved && "text-muted-foreground")}>
      <span
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-3xs font-semibold",
          place === null || comment.spot === null
            ? "bg-muted"
            : "bg-primary text-primary-foreground",
        )}
      >
        {place ?? ""}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">
          {by} · <ArtifactAge at={comment.madeAt} full />
          {comment.spot !== null && place === null ? " · on a spot" : null}
          {place !== null && placedAt !== null
            ? ` · pinned when the page was ${placedAt} px wide, so it may point elsewhere now`
            : null}
        </p>
        {comment.quote === undefined ? null : <Quote>{comment.quote}</Quote>}
        <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{comment.text}</p>
      </div>
      {mayChange ? (
        <Button size="sm" variant="ghost-muted" onClick={() => void resolve()}>
          {resolved ? <Undo2Icon /> : <CheckIcon />}
          {resolved ? "Reopen" : "Resolve"}
        </Button>
      ) : null}
    </li>
  );
}

/** Starts a comment, on a spot where the artifact has any. */
export function CommentButton({
  artifact,
  draft,
}: {
  readonly artifact: MoorageArtifact;
  readonly draft: CommentDraft;
}) {
  const on = draft.placing || (draft.unfolded && !takesSpots(artifact));
  return (
    <Button
      size="sm"
      variant={on ? "outline" : "ghost"}
      aria-pressed={on}
      aria-label="Comment"
      onClick={() =>
        draft.change({ ...ALL_OF_IT, unfolded: !on, placing: !on && takesSpots(artifact) })
      }
    >
      <MessageSquarePlusIcon />
      <span className="@max-md/item:hidden">Comment</span>
    </Button>
  );
}

/**
 * What people and agents wrote on this version, always in reach under the artifact. It takes no
 * room while there is nothing to show.
 */
export function ArtifactComments({
  environmentId,
  artifact,
  draft,
  send,
}: {
  readonly environmentId: EnvironmentId;
  readonly artifact: MoorageArtifact;
  readonly draft: CommentDraft;
  /** Puts the open comments into a message. */
  readonly send: { readonly label: string; readonly onSend: () => void };
}) {
  const mayChange = useMayChangeArtifacts(environmentId);
  const [showResolved, setShowResolved] = useState(false);
  const { comments } = artifact;
  const open = openComments(artifact);
  const { unfolded } = draft;
  if (comments === undefined || (comments.length === 0 && !unfolded)) return null;
  const resolved = comments.filter((comment) => comment.resolvedAt !== null);
  const writable = mayChange && artifact.removedAt === null;

  const rows = (shown: ReadonlyArray<MoorageArtifactComment>) =>
    shown.map((comment) => {
      const at = open.indexOf(comment);
      return (
        <CommentRow
          key={comment.id}
          environmentId={environmentId}
          comment={comment}
          place={at < 0 ? null : at + 1}
          placedAt={otherWidthOf(comment, draft.frameWidth)}
          mayChange={writable}
        />
      );
    });
  const Fold = unfolded ? ChevronDownIcon : ChevronUpIcon;

  return (
    <section aria-label="Comments" className="shrink-0 border-t">
      <div className="flex min-h-11 items-center justify-between gap-2 px-2">
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={unfolded}
          onClick={() => draft.change({ unfolded: !unfolded, placing: false })}
        >
          <Fold />
          {open.length === 0 ? (
            "Comments"
          ) : (
            <span>
              {open.length} open
              <span className="@max-md/item:sr-only">
                {open.length === 1 ? " comment" : " comments"}
              </span>
            </span>
          )}
        </Button>
        {open.length > 0 ? (
          <Button size="sm" variant="outline" onClick={send.onSend}>
            <MessageSquareShareIcon />
            {send.label}
          </Button>
        ) : null}
      </div>
      {unfolded ? (
        <div className="max-h-[min(40dvh,22rem)] overflow-y-auto overscroll-contain px-4 pb-3">
          {open.length > 0 ? <ul className="divide-y">{rows(open)}</ul> : null}
          {resolved.length > 0 ? (
            <>
              <Button
                size="sm"
                variant="ghost-muted"
                className="-ml-2"
                onClick={() => setShowResolved(!showResolved)}
              >
                {showResolved ? "Hide resolved" : `Show ${resolved.length} resolved`}
              </Button>
              {showResolved ? <ul className="divide-y">{rows(resolved)}</ul> : null}
            </>
          ) : null}
          {writable && draft.spot === null ? (
            <div className="pt-1">
              <CommentForm
                environmentId={environmentId}
                artifact={artifact}
                draft={draft}
                {...(draft.quote === null ? {} : { onCancel: () => draft.change(ALL_OF_IT) })}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
