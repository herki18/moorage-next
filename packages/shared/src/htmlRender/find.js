import { findInElement } from "../findText.ts";
import { FIND_METHOD, FOUND_METHOD } from "./protocol.ts";

// Served with the page, so pages drawn before there was a search can be searched too.
if (window.parent !== window) {
  const send = (params) =>
    window.parent.postMessage({ jsonrpc: "2.0", method: FOUND_METHOD, params }, "*");
  const style = document.createElement("style");
  style.textContent =
    "::highlight(t3-found){background-color:#fde68a;color:#1c1917}" +
    "::highlight(t3-found-now){background-color:#f59e0b;color:#1c1917}";

  function find(words, at, copied) {
    if (!style.isConnected) document.head.append(style);
    const folds = (range) => {
      const found = [];
      for (let part = range.startContainer.parentElement; part; part = part.parentElement)
        if (part.localName === "details" && !part.open) found.push(part);
      return found;
    };
    // A part on another tab of the page has no place to go to. One folded away can be opened.
    const places = findInElement(document.body, words, copied).filter(
      (range) => range.getClientRects().length > 0 || folds(range).length > 0,
    );
    const now = places[places.length === 0 ? 0 : at % places.length];
    if (now) for (const fold of folds(now)) fold.open = true;
    if (window.Highlight && CSS.highlights) {
      // A copied text can be a whole section, which the strong colour would shout.
      const soft = copied ? [now] : places.filter((place) => place !== now);
      CSS.highlights.set("t3-found", new Highlight(...soft.filter(Boolean)));
      CSS.highlights.set("t3-found-now", now && !copied ? new Highlight(now) : new Highlight());
    }
    // Only for a part of the page that scrolls by itself; the host scrolls the page.
    now?.startContainer.parentElement?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const top = now ? now.getBoundingClientRect().top + window.scrollY : 0;
    send({ words, total: places.length, top });
  }

  window.addEventListener("message", ({ data, source }) => {
    if (source !== window.parent || data?.jsonrpc !== "2.0" || data.method !== FIND_METHOD) return;
    const { words, at, copied } = data.params ?? {};
    if (typeof words === "string" && Number.isInteger(at) && at >= 0)
      find(words, at, copied === true);
  });
  if (document.readyState === "complete") send({ ready: true });
  else window.addEventListener("load", () => send({ ready: true }));
}
