import { expect, it } from "@effect/vitest";

import { placePageAnswers } from "./pageAnswers.ts";

it("keeps what is written, and changes a page's own answers in place", () => {
  const page = { draftKey: "env:thread", title: "The brief" };
  const first = placePageAnswers({ ...page, draft: "Hello", text: "1. Yes" }).next;
  expect(first).toBe("Hello\n\nMy answers in “The brief”:\n1. Yes");
  const second = placePageAnswers({ ...page, draft: `${first}\n\nThanks`, text: "1. No" }).next;
  expect(second).toBe("Hello\n\nMy answers in “The brief”:\n1. No\n\nThanks");
  // Once the person changed them, they are the person's words.
  const changed = second.replace("1. No", "1. Maybe");
  expect(placePageAnswers({ ...page, draft: changed, text: "1. Yes" }).next).toBe(
    `${changed}\n\nMy answers in “The brief”:\n1. Yes`,
  );
});
