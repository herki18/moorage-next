import { type HtmlRenderReference, htmlRenderPageScale } from "@t3tools/shared/htmlRender";
import type { ComponentProps } from "react";

import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { ScaledHtmlPage } from "./ScaledHtmlPage";

/** The width a page is laid out at in a box this wide, and how much smaller it is drawn. */
export const htmlPageLayout = ({ pageWidth }: HtmlRenderReference, boxWidth: number) => ({
  width: pageWidth ?? boxWidth,
  scale: htmlRenderPageScale(pageWidth, boxWidth),
});

/** In the place of T3 Code's HtmlRenderDocument, for a page that may have a width of its own. */
export function ScaledHtmlRenderDocument({
  page,
  ...document
}: ComponentProps<typeof HtmlRenderDocument> & {
  readonly page: {
    readonly pageWidth: number | undefined;
    readonly height: number;
    readonly scale: number;
  };
}) {
  return (
    <ScaledHtmlPage {...page}>
      <HtmlRenderDocument {...document} />
    </ScaledHtmlPage>
  );
}
