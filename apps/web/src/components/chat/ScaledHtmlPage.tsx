import type { CSSProperties, ReactNode } from "react";

/**
 * A page laid out at its own width and drawn at `scale`. A transform rather than `zoom`, which not
 * every browser passes on to the document in a frame. Without a width of its own the page takes
 * the size in `flow`, in the same elements: a page can report its width late, and moving a frame
 * would load it again.
 */
export function ScaledHtmlPage(props: {
  readonly pageWidth: number | undefined;
  readonly height: number;
  readonly scale: number;
  readonly flow?: CSSProperties;
  readonly children: ReactNode;
}) {
  const { pageWidth, height, scale } = props;
  return (
    <div
      className="relative mx-auto overflow-hidden"
      style={
        pageWidth === undefined
          ? { width: "100%", height, ...props.flow }
          : { width: pageWidth * scale, height: height * scale }
      }
    >
      <div
        className="absolute top-0 left-0 size-full origin-top-left"
        style={
          pageWidth === undefined
            ? undefined
            : { width: pageWidth, height, transform: `scale(${scale})` }
        }
      >
        {props.children}
      </div>
    </div>
  );
}
