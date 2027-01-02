import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  copiedLinkAppUrl,
  hasHostedPairingRequest,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("copies links to this page's address, never to T3 Code's hosted app", () => {
    const at = (href: string) => vi.stubGlobal("window", { location: new URL(href) });
    at("https://host.tailnet.example:9450/env-1/thread-1");
    expect(copiedLinkAppUrl()).toBe("https://host.tailnet.example:9450");
    // The desktop app's window has an address no browser can open.
    at("t3code://app/index.html");
    expect(copiedLinkAppUrl()).toBeNull();
  });

  it("reads hosted pairing host and query token parameters", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });
    expect(hasHostedPairingRequest(url)).toBe(true);
  });
});
