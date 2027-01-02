import { ADD_MESSAGE_METHOD } from "./protocol.ts";

const NO_ANSWER_MS = 1500;
const SHOWN_MS = 5000;
let nextId = 0;

/** Says what became of the answers, beside the button that was pressed. */
function tell(button, words) {
  document.getElementById("t3-answers-note")?.remove();
  const note = document.createElement("div");
  note.id = "t3-answers-note";
  note.setAttribute("role", "status");
  note.textContent = words;
  const box = (button ?? document.body).getBoundingClientRect();
  const left = Math.max(8, Math.min(box.left + scrollX, innerWidth - 268));
  note.style.cssText =
    `all:initial;position:absolute;z-index:2147483647;left:${left}px;` +
    "top:0;box-sizing:border-box;max-width:260px;" +
    "padding:6px 10px;border:1px solid var(--border);border-radius:var(--radius);" +
    "background:var(--popover);color:var(--popover-foreground);font:13px/1.4 var(--font-sans);" +
    "box-shadow:0 8px 24px rgb(0 0 0/20%)";
  // The frame is as tall as its page, so below a last button the note would be cut off.
  const end = document.documentElement.scrollHeight;
  document.body.append(note);
  const below = (button ? box.bottom : box.top) + scrollY + 6;
  const fits = below + note.offsetHeight <= end;
  note.style.top = `${fits ? below : Math.max(0, box.top + scrollY - note.offsetHeight - 6)}px`;
  setTimeout(() => note.remove(), SHOWN_MS);
}

function send(text) {
  const native = window.ReactNativeWebView;
  if (window.parent === window && !native) return Promise.resolve(false);
  return new Promise((resolve) => {
    const id = "t3-answers-" + ++nextId;
    const finish = (taken) => {
      clearTimeout(timer);
      window.removeEventListener("message", listen);
      resolve(taken);
    };
    const listen = ({ data }) => {
      if (data?.jsonrpc === "2.0" && data.id === id) finish("result" in data);
    };
    const timer = setTimeout(() => finish(false), NO_ANSWER_MS);
    window.addEventListener("message", listen);
    const message = {
      jsonrpc: "2.0",
      id,
      method: ADD_MESSAGE_METHOD,
      params: { role: "user", content: { type: "text", text } },
    };
    if (window.parent !== window) window.parent.postMessage(message, "*");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else native.postMessage(JSON.stringify(message));
  });
}

/** What a page calls from a button to put the reader's answers into the message box, unsent. */
export function offerAnswers() {
  window.putInMessage = async (text) => {
    const words = String(text ?? "").trim();
    if (!words || navigator.userActivation?.isActive === false) return false;
    const pressed = window.event?.target?.closest?.("button,input,a,[role=button]");
    const taken = await send(words);
    tell(
      pressed,
      taken
        ? "Added to your message. Check it and send."
        : "No message box can take this now. Open the page in its thread to answer.",
    );
    return taken;
  };
}
