import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  HTML_RENDER_COLUMN_WIDTH,
  htmlRenderFitHeight,
  type HtmlRenderReference,
} from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import {
  Maximize2Icon,
  Minimize2Icon,
  MinusIcon,
  MonitorIcon,
  MonitorOffIcon,
  PlusIcon,
  ScanIcon,
  XIcon,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ScaledHtmlPage } from "./ScaledHtmlPage";

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2;
const MIN_FIT_SCALE = 0.25;

/**
 * Takes the screen with the whole document, not the dialog: tooltips and the image viewer mount
 * outside the dialog, and only what is inside the full-screen element shows.
 */
function useDocumentFullscreen() {
  const { document } = useOwnerWindow();
  const active = useSyncExternalStore(
    (onChange) => {
      document.addEventListener("fullscreenchange", onChange);
      return () => document.removeEventListener("fullscreenchange", onChange);
    },
    () => document.fullscreenElement === document.documentElement,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gives the screen back when the dialog closes or its thread unmounts
  useEffect(
    () => () => {
      if (document.fullscreenElement === document.documentElement) {
        void document.exitFullscreen().catch(() => undefined);
      }
    },
    [document],
  );
  return {
    supported: document.fullscreenEnabled === true,
    active,
    enter: () => void document.documentElement.requestFullscreen().catch(() => undefined),
    exit: () => void document.exitFullscreen().catch(() => undefined),
  };
}

function ToolbarButton(props: {
  readonly label: string;
  readonly variant: "media-action" | "ghost";
  readonly onClick: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={props.label}
          size="icon-sm"
          variant={props.variant}
          disabled={props.disabled}
          onClick={props.onClick}
        />
      }
      label={props.label}
      side="bottom"
    >
      {props.children}
    </SharedTooltipTrigger>
  );
}

export function HtmlRenderDialog(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly src: string;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef?: ScopedThreadRef | undefined;
  readonly onComplete?: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { title } = props.htmlRender;
  // An artifact can be opened large before its page has told anyone its width.
  const [reportedPageWidth, setReportedPageWidth] = useState<number>();
  const pageWidth = props.htmlRender.pageWidth ?? reportedPageWidth;
  const [zoom, setZoom] = useState(1);
  const [chosenFit, setFit] = useState<boolean>();
  const fit = chosenFit ?? pageWidth !== undefined;
  const [filled, setFilled] = useState(false);
  const screen = useDocumentFullscreen();
  // Kept apart from `filled`, so leaving full screen returns to the size it was entered from.
  const wide = filled || screen.active;
  // The card's toolbar lies on the dark backdrop. A wide page brings the app's own background, which
  // the desktop app's window buttons are colored for.
  const variant = wide ? "ghost" : "media-action";
  const { document } = useOwnerWindow();
  const [opener] = useState(() => document.activeElement);
  const popupRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLIFrameElement>(null);
  // Safari types at the text cursor, not at the focus, so a cursor left in the message box would
  // take the keys pressed here. It goes back on close, unless something else was selected since.
  const holdPopup = (popup: HTMLDivElement) => {
    popupRef.current = popup;
    const selection = document.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    selection?.removeAllRanges();
    return () => {
      if (range && selection?.rangeCount === 0) selection.addRange(range);
    };
  };
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const [room, setRoom] = useState<number>();
  // Callback refs, since the popup can mount after this component's first commit.
  const measureBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      // Rounded like clientWidth, so the two writes agree at fractional widths.
      if (entry) setWidth(Math.round(entry.contentRect.width));
    });
  };
  const measureRoom = (probe: HTMLDivElement) => {
    setRoom(probe.clientHeight);
    return observeResize(probe, ([entry]) => {
      if (entry) setRoom(Math.floor(entry.contentRect.height));
    });
  };
  const [contentHeight, setContentHeight] = useState<number>();
  // Zoom divides the page's layout width, so the page reflows to fill the card
  // at every level, and the frame is as tall as the page so only the card scrolls.
  // Fit keeps the layout width instead: a page that reflowed would change the height being fitted.
  const layoutWidth = pageWidth ?? (fit ? width : width / zoom);
  const padding = pageWidth === undefined ? 16 : 0;
  const height = htmlRenderFitHeight(props.htmlRender, layoutWidth, contentHeight);
  // A page with its own width also grows, until it reaches a side of the window.
  const fitScale = Math.min(
    pageWidth === undefined ? 1 : width / pageWidth,
    room === undefined ? 1 : Math.max(MIN_FIT_SCALE, (room - 2 * padding) / height),
  );
  const scale = fit ? fitScale : zoom;
  // Must not depend on the width: a scrollbar that changes it would come and go forever.
  const fitScrolls = room !== undefined && height * MIN_FIT_SCALE > room;
  const zoomTo = (next: number) => {
    setFit(false);
    setZoom(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next)));
  };
  const fitLabel = gt({ context: "button, shrinks a page until all of it shows" })`Fit`;
  const stepBack = () => {
    if (screen.active) screen.exit();
    else if (filled) setFilled(false);
    else props.onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (
          details.reason === "escape-key" &&
          (details.event.metaKey ||
            details.event.ctrlKey ||
            details.event.altKey ||
            details.event.shiftKey)
        ) {
          details.cancel();
          return;
        }
        if (details.reason === "escape-key" && wide) {
          details.cancel();
          stepBack();
          return;
        }
        props.onClose();
      }}
    >
      <DialogPopup
        variant="media"
        showCloseButton={false}
        bottomStickOnMobile={false}
        // One pixel out on each side, past the popup's transparent border.
        className={wide ? "fixed -inset-px max-h-none max-w-none" : "row-start-1"}
        ref={holdPopup}
        initialFocus={popupRef}
      >
        <DialogTitle className="sr-only">{gt`Expanded ${{ title }} preview`}</DialogTitle>
        {/* 1144px is the widest the server measures a page; pages are written for the reply column and can stretch badly beyond it, so only the reader's choice goes wider. */}
        <div
          className={cn(
            "relative",
            wide
              ? "size-full bg-background text-foreground [--page-room:calc(100dvh-var(--chrome-top)-2.5rem)]"
              : "w-[min(92vw,1176px,var(--page-fit,100vw))] [--page-room:min(86vh,calc(100vh-160px))]",
            // Full screen has no window buttons to keep clear of.
            screen.active
              ? "[--chrome-top:0px]"
              : "[--chrome-top:var(--media-dialog-titlebar-height)]",
          )}
          // The card closes in on a page whose shape is known, with room left for the toolbar.
          style={
            pageWidth === undefined || !fit
              ? undefined
              : ({
                  "--page-fit": `max(24rem,var(--page-room)*${pageWidth / height})`,
                } as CSSProperties)
          }
        >
          {wide ? <div className="h-(--chrome-top) [-webkit-app-region:drag]" /> : null}
          <div
            ref={measureRoom}
            aria-hidden
            className="pointer-events-none invisible absolute h-(--page-room)"
          />
          <div
            className={cn(
              "flex h-10 min-w-0 items-center gap-1 text-xs",
              wide ? "border-b px-2" : "pb-1 text-white/80",
            )}
          >
            <span className="me-auto truncate pe-2" dir={textDirection(title)}>
              {title}
            </span>
            <ToolbarButton
              variant={variant}
              label={gt`Zoom out`}
              disabled={scale <= MIN_ZOOM}
              onClick={() => zoomTo(Math.ceil(scale * 4) / 4 - 0.25)}
            >
              <MinusIcon />
            </ToolbarButton>
            <Button
              aria-label={gt`Reset zoom`}
              size="sm"
              variant={variant}
              onClick={() => zoomTo(1)}
            >
              {Math.round(scale * 100)}%
            </Button>
            <ToolbarButton
              variant={variant}
              label={gt`Zoom in`}
              disabled={scale >= MAX_ZOOM}
              onClick={() => zoomTo(Math.floor(scale * 4) / 4 + 0.25)}
            >
              <PlusIcon />
            </ToolbarButton>
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={fitLabel}
                  aria-pressed={fit}
                  size="sm"
                  variant={wide && fit ? "outline" : variant}
                  onClick={() => setFit(!fit)}
                />
              }
              label={gt`Show the whole page without scrolling`}
              side="bottom"
            >
              {/* Longer in other languages, where a phone has no room for the word. */}
              <ScanIcon className="sm:hidden" />
              <span className="max-sm:hidden">{fitLabel}</span>
            </SharedTooltipTrigger>
            {screen.active ? null : (
              <ToolbarButton
                variant={variant}
                label={filled ? gt`Back to smaller view` : gt`Fill window`}
                onClick={() => setFilled(!filled)}
              >
                {filled ? <Minimize2Icon /> : <Maximize2Icon />}
              </ToolbarButton>
            )}
            {screen.supported ? (
              <ToolbarButton
                variant={variant}
                label={screen.active ? gt`Exit full screen` : gt`Full screen`}
                onClick={screen.active ? screen.exit : screen.enter}
              >
                {screen.active ? <MonitorOffIcon /> : <MonitorIcon />}
              </ToolbarButton>
            ) : null}
            <ToolbarButton variant={variant} label={gt`Close`} onClick={props.onClose}>
              <XIcon />
            </ToolbarButton>
          </div>
          {/* Keep the measured width fixed when a page reflows just enough to toggle the scrollbar. */}
          <div
            className={cn(
              "overflow-y-auto overscroll-contain",
              // The measured width is rounded, so a fitted page can be a fraction too wide.
              pageWidth !== undefined && (fit ? "overflow-x-hidden" : "overflow-x-auto"),
              (pageWidth === undefined || !fit || fitScrolls) && "scrollbar-gutter-stable",
              pageWidth !== undefined && "flex flex-col",
              pageWidth !== undefined && wide ? "bg-muted" : "bg-background",
              wide
                ? "h-(--page-room)"
                : "max-h-(--page-room) rounded-lg shadow-2xl ring-1 ring-border/70",
            )}
            style={{ padding }}
          >
            <div
              ref={measureBox}
              className={pageWidth === undefined ? undefined : "my-auto shrink-0"}
            >
              <ScaledHtmlPage
                pageWidth={pageWidth}
                height={height}
                scale={scale}
                flow={{ zoom: scale, width: fit ? width : "100%" }}
              >
                <HtmlRenderDocument
                  key={props.src}
                  frameRef={previewRef}
                  src={props.src}
                  title={title}
                  pageId={props.htmlRender.attachmentId}
                  threadRef={props.threadRef}
                  className="block size-full outline-none"
                  awaitingHeight={contentHeight === undefined}
                  onContentHeight={(height, measured) => {
                    setContentHeight(height);
                    setReportedPageWidth(measured.pageWidth);
                    // Focus given to a frame before its page arrives stays with the blank document
                    // the page replaces, so the popup holds it until the first height. A fast page
                    // sends that while focus is still where it was before the popup opened.
                    const active = document.activeElement;
                    if (
                      contentHeight === undefined &&
                      (active === popupRef.current || active === opener || active === document.body)
                    )
                      previewRef.current?.focus({ preventScroll: true });
                  }}
                  {...(props.onComplete ? { onComplete: props.onComplete } : {})}
                  onCite={props.onCite}
                  onAskInSideChat={props.onAskInSideChat}
                  onSelectionHandled={props.onClose}
                  onUnhandledEscape={stepBack}
                />
              </ScaledHtmlPage>
            </div>
          </div>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
