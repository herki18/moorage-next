import { expect, it } from "vite-plus/test";

import "~/index.css";
import { chunkLoadState, handleChunkLoadErrors } from "~/lib/chunkReloadGuard";
import { render } from "../../../test/render";

import { latePanel } from "./latePanel";

it("keeps the app open and offers another try when its file can't be loaded", async () => {
  handleChunkLoadErrors();
  let tries = 0;
  const Panel = latePanel(async () => {
    tries += 1;
    if (tries > 1) return { default: () => <p>Opened</p> };
    // As Vite reports a missing file.
    const payload = new TypeError("Failed to fetch dynamically imported module: panel.js");
    window.dispatchEvent(
      Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload }),
    );
    throw payload;
  });

  await using screen = await render(<Panel />);
  await expect.element(screen.getByRole("alert")).toBeVisible();
  expect(chunkLoadState.reloadScheduled).toBe(false);
  await screen.getByRole("button", { name: "Try again" }).click();
  await expect.element(screen.getByText("Opened")).toBeVisible();
});
