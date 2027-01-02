import { expect, it } from "@effect/vitest";

import { placePageAnswers } from "./pageAnswers.ts";

it("keeps what is written, and changes a page's own answers in place", () => {
  const page = { draftKey: "env:thread", pageId: "page-1", title: "The brief" };
  const put = (draft: string, text: string, other: { pageId?: string } = {}) =>
    placePageAnswers({ ...page, ...other, draft, text })!.next;
  const first = put("Hello", "1. Yes");
  expect(first).toBe("Hello\n\nMy answers in “The brief”:\n1. Yes");
  const second = put(`${first}\n\nThanks`, "1. No");
  expect(second).toBe("Hello\n\nMy answers in “The brief”:\n1. No\n\nThanks");
  // Once the person changed them, they are the person's words.
  const changed = second.replace("1. No", "1. Maybe");
  expect(put(changed, "1. Yes")).toBe(`${changed}\n\nMy answers in “The brief”:\n1. Yes`);
  // Another page with the same title has answers of its own.
  expect(put(first, "2. Blue", { pageId: "page-2" })).toBe(
    `${first}\n\nMy answers in “The brief”:\n2. Blue`,
  );
});

it("still finds a page's answers after new ones were too long for the draft", () => {
  const page = { draftKey: "env:long", pageId: "page-1", title: "The brief" };
  const draft = placePageAnswers({ ...page, draft: "", text: "1. Yes" })!.next;
  expect(
    placePageAnswers({ ...page, draft, text: "1. Far too long", fits: () => false }),
  ).toBeNull();
  expect(placePageAnswers({ ...page, draft, text: "1. No" })!.next).toBe(
    "My answers in “The brief”:\n1. No",
  );
});
