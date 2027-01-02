/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_FIND_PARAM,
  HTML_RENDER_FIND_VERSION,
  HTML_RENDER_MAX_FIT_HEIGHT,
  htmlRenderPageScale,
} from "@t3tools/shared/htmlRender";
import { ExternalLinkIcon, Maximize2Icon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { ExpandedHtmlRender, previewSrc } from "~/components/chat/HtmlRenderFrame";
import { ScaledHtmlPage } from "~/components/chat/ScaledHtmlPage";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "~/components/chat/ExpandedImagePreview";
import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview";
import { HtmlRenderDocument } from "~/components/files/BrowserDocumentFrame";
import {
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
} from "~/components/files/fileSurfaceChrome";
import { AttachmentImage } from "~/components/media/AttachmentImage";
import { toastManager } from "~/components/ui/toast";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { OwnPageWidth } from "./ArtifactComments";
import { freshUrl, resourceOf } from "./files";
import { isDrawnPage, type Artifact } from "./kinds";
import { picturesAround } from "./picturesAround";
import { SiteFrame } from "./SiteFrame";
import { usePictureUrl } from "./usePictureUrl";

const Unreadable = () => (
  <FileSurfaceFailure message="This file could not be opened. Reload the page to try again." />
);

interface ContentProps {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly file: NonNullable<Artifact["file"]>;
  /** The open artifact's line, which takes its buttons; undefined where it stands beside another. */
  readonly bar: HTMLElement | null | undefined;
}

/** Drawn over a picture or a page, the size of it: the comments' pins. */
type Spots = { readonly spots?: ReactNode };

/** A viewer that scrolls by itself fills the panel, or stands at a height of its own beside another. */
const heightIn = (bar: ContentProps["bar"]) =>
  bar === undefined ? "h-[min(70dvh,52rem)]" : "h-full";

/** What can be done to this kind of artifact, in the line above it. */
const InBar = ({
  bar,
  children,
}: {
  readonly bar: ContentProps["bar"];
  readonly children: ReactNode;
}) => (bar ? createPortal(children, bar) : null);

/** T3 Code's viewer for the file. It asks for its addresses itself, for showing and for saving. */
function Viewer({
  environmentId,
  artifact: { number, revision },
  file,
  ...how
}: Omit<ContentProps, "bar"> &
  Pick<React.ComponentProps<typeof AttachmentFilePreview>, "sourceOnly" | "actionsTarget">) {
  return (
    <AttachmentFilePreview
      name={file.name}
      mimeType={file.mimeType}
      sizeBytes={file.sizeBytes}
      asset={{ environmentId, resource: resourceOf({ number, revision }) }}
      {...how}
    />
  );
}

/** A picture fits its space; a click opens T3 Code's viewer, which zooms and steps with the arrows. */
function PictureContent({
  environmentId,
  artifact,
  file,
  list,
  spots,
}: ContentProps & Spots & { readonly list: ReadonlyArray<Artifact> }) {
  const { state, onError } = usePictureUrl(environmentId, artifact);
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);

  const open = async () => {
    const shown = await picturesAround({ environmentId, artifact }, list);
    if (shown) setPreview(shown);
    else toastManager.add({ type: "error", title: "Could not open this picture" });
  };
  return (
    <>
      {state._tag === "Success" ? (
        <button
          type="button"
          aria-label={`Open ${artifact.title} large`}
          onClick={() => void open()}
          className="flex w-full cursor-zoom-in justify-center bg-muted/40 p-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="relative inline-flex max-w-full">
            <AttachmentImage
              name={file.name}
              mimeType={file.mimeType}
              src={state.url}
              alt={artifact.title}
              onError={onError}
              className="max-h-[min(64dvh,48rem)] max-w-full rounded-sm"
            />
            {spots}
          </span>
        </button>
      ) : (
        <div className="flex h-64">
          {state._tag === "Loading" ? <FileSurfaceLoading /> : <Unreadable />}
        </div>
      )}
      {preview ? <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} /> : null}
    </>
  );
}

/** Served like this, a page can look for words in itself, also one from before there was a search. */
function findable(src: string) {
  const url = new URL(src);
  url.searchParams.set(HTML_RENDER_FIND_PARAM, HTML_RENDER_FIND_VERSION);
  return url.href;
}

type PageDocument = ComponentProps<typeof HtmlRenderDocument>;

interface PageProps extends Pick<PageDocument, "onCite" | "onAskInSideChat" | "onComment"> {
  /** Shows how the page is written in its place. */
  readonly source: boolean;
  /** The thread the page stands beside, whose message takes the words selected in it. */
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onEscape: () => void;
}

/**
 * A page an agent drew, in T3 Code's sandboxed frame. It runs from its signed address, in an origin
 * of its own, so nothing in it reaches the app.
 */
function DrawnPage({
  environmentId,
  artifact,
  file,
  bar,
  source,
  threadRef,
  onCite,
  onAskInSideChat,
  onComment,
  onEscape,
  spots,
}: ContentProps & Spots & PageProps) {
  // The same as in the chat, so answering in either place changes the same words.
  const pageId = artifact.attachmentId ?? `artifact:${artifact.number}`;
  // The frame keeps the first address it loads, so later ones do not start the page again.
  const [src, setSrc] = useState<string | null>(null);
  const state = useLongLivedAssetUrl(src === null ? environmentId : null, resourceOf(artifact));
  if (src === null && state._tag === "Success")
    // The page sends Escape and what is selected only when its address asks for it.
    setSrc(findable(previewSrc(state.url, true)));
  const [height, setHeight] = useState(480);
  // An artifact is only its file, so the page tells its own width.
  const [pageWidth, setPageWidth] = useState<number>();
  const [width, setWidth] = useState(0);
  const scale = htmlRenderPageScale(pageWidth, width);
  const measureBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  const [largeSrc, setLargeSrc] = useState<string | null>(null);
  const openLarge = async () => {
    const url = await freshUrl(environmentId, resourceOf(artifact));
    if (url !== null) setLargeSrc(previewSrc(url, true));
    else toastManager.add({ type: "error", title: "Could not open this page" });
  };
  return (
    <>
      <InBar bar={bar}>
        <FileSurfaceAction label="Expand page" onPress={() => void openLarge()}>
          <Maximize2Icon className="size-3.5" />
        </FileSurfaceAction>
      </InBar>
      {source ? (
        // The line above has the buttons, so the viewer draws none.
        <div className={cn("flex flex-col", heightIn(bar))}>
          <Viewer
            environmentId={environmentId}
            artifact={artifact}
            file={file}
            sourceOnly
            actionsTarget={null}
          />
        </div>
      ) : (
        <div
          ref={measureBox}
          className="relative flex flex-col"
          style={src === null ? { height } : undefined}
        >
          {src !== null ? (
            <div
              className="relative mx-auto"
              style={{ width: pageWidth === undefined ? "100%" : pageWidth * scale }}
            >
              <ScaledHtmlPage pageWidth={pageWidth} height={height} scale={scale}>
                <HtmlRenderDocument
                  src={src}
                  title={artifact.title}
                  pageId={pageId}
                  threadRef={threadRef}
                  onCite={onCite}
                  onAskInSideChat={onAskInSideChat}
                  onComment={onComment}
                  className="block size-full"
                  onContentHeight={(next, measured) => {
                    setHeight(Math.min(HTML_RENDER_MAX_FIT_HEIGHT, Math.max(160, next)));
                    setPageWidth(measured.pageWidth);
                  }}
                  onUnhandledEscape={onEscape}
                />
              </ScaledHtmlPage>
              <OwnPageWidth value={pageWidth}>{spots}</OwnPageWidth>
            </div>
          ) : state._tag === "Failure" ? (
            <Unreadable />
          ) : (
            <FileSurfaceLoading />
          )}
        </div>
      )}
      {largeSrc !== null ? (
        <ExpandedHtmlRender
          environmentId={environmentId}
          resource={resourceOf(artifact)}
          src={largeSrc}
          threadRef={threadRef}
          onCite={onCite}
          onAskInSideChat={onAskInSideChat}
          htmlRender={{
            attachmentId: pageId,
            title: artifact.title,
            height,
            ...(pageWidth === undefined ? {} : { pageWidth, heights: [[pageWidth, height]] }),
          }}
          onClose={() => setLargeSrc(null)}
        />
      ) : null}
    </>
  );
}

/** A website runs from its own files under one signed address, which a new tab can open too. */
function SiteContent({ environmentId, artifact, bar }: ContentProps) {
  // The frame keeps the first address, so a fresh one does not take the site back to its start.
  const [src, setSrc] = useState<string | null>(null);
  const state = useLongLivedAssetUrl(environmentId, resourceOf(artifact));
  const url = state._tag === "Success" ? state.url : null;
  if (src === null && url !== null) setSrc(url);
  return (
    <div className={cn("flex flex-col", heightIn(bar))}>
      {url === null ? null : (
        <InBar bar={bar}>
          <FileSurfaceAction
            label="Open in a new tab"
            onPress={() => window.open(url, "_blank", "noopener,noreferrer")}
          >
            <ExternalLinkIcon className="size-3.5" />
          </FileSurfaceAction>
        </InBar>
      )}
      {src !== null ? (
        <SiteFrame src={src} title={artifact.title} />
      ) : state._tag === "Failure" ? (
        <Unreadable />
      ) : (
        <FileSurfaceLoading />
      )}
    </div>
  );
}

/** Everything else opens in the viewer T3 Code has for that kind of file. */
function ViewerContent({ bar, ...props }: ContentProps) {
  const { mimeType } = props.file;
  return (
    <div
      className={cn(
        "flex flex-col",
        mimeType.startsWith("audio/")
          ? "h-32"
          : mimeType.startsWith("video/")
            ? "aspect-[16/10] max-h-[70dvh]"
            : heightIn(bar),
      )}
    >
      <Viewer {...props} actionsTarget={bar ?? null} />
    </div>
  );
}

/** The artifact itself, opened with the parts T3 Code has for it. */
export function ArtifactContent({
  environmentId,
  artifact,
  list,
  bar,
  source = false,
  threadRef,
  onCite,
  onAskInSideChat,
  onComment,
  onEscape,
  spots,
}: Spots & {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
  readonly list: ReadonlyArray<Artifact>;
  readonly bar?: ContentProps["bar"];
  readonly source?: boolean;
  readonly threadRef?: PageProps["threadRef"];
  readonly onCite?: PageProps["onCite"];
  readonly onAskInSideChat?: PageProps["onAskInSideChat"];
  readonly onComment?: PageProps["onComment"];
  /** Escape pressed inside a page that runs in a frame, which keeps its own keys. */
  readonly onEscape: () => void;
}) {
  const { kind, file } = artifact;
  if (!file)
    return (
      <div className="flex h-40">
        <Unreadable />
      </div>
    );
  const props = { environmentId, artifact, file, bar };
  if (kind === "picture" || kind === "snap")
    return <PictureContent {...props} list={list} spots={spots} />;
  if (kind === "website") return <SiteContent {...props} />;
  if (isDrawnPage(artifact))
    return (
      <DrawnPage
        {...props}
        source={source}
        threadRef={threadRef}
        onCite={onCite}
        onAskInSideChat={onAskInSideChat}
        onComment={onComment}
        onEscape={onEscape}
        spots={spots}
      />
    );
  return <ViewerContent {...props} />;
}
