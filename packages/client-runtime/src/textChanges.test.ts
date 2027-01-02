import { expect, it } from "@effect/vitest";

import { type Passage, textChanges } from "./textChanges.ts";

const heading = (text: string): Passage => ({ text, isHeading: true });
const passages = (...texts: ReadonlyArray<string>) => texts.map((text) => ({ text }));

it("marks the words that changed, and says which heading each change is under", () => {
  const before = [
    heading("Costs"),
    ...passages("The plan costs 40 euros a month.", "Nobody pays twice."),
    heading("Risks"),
    ...passages("None that we know of today."),
  ];
  const after = [
    heading("Costs"),
    ...passages("The plan costs 55 euros a month."),
    heading("Risks"),
    ...passages("None that we know of today.", "The supplier may close."),
  ];
  expect(textChanges(before, after)).toEqual([
    {
      is: "changed",
      under: "Costs",
      parts: [
        { text: "The plan costs " },
        { text: "40", is: "removed" },
        { text: "55", is: "added" },
        { text: " euros a month." },
      ],
    },
    { is: "removed", under: "Costs", parts: [{ text: "Nobody pays twice.", is: "removed" }] },
    { is: "added", under: "Risks", parts: [{ text: "The supplier may close.", is: "added" }] },
  ]);
  expect(textChanges(after, after)).toEqual([]);
});

it("tells a changed heading from what stands under it", () => {
  const changes = textChanges(
    [heading("Three risks"), ...passages("One")],
    [heading("Four risks"), ...passages("One", "Two")],
  );
  expect(changes?.map(({ isHeading, under }) => [isHeading, under])).toEqual([
    [true, "Four risks"],
    [undefined, "Four risks"],
  ]);
});

it("keeps two passages apart that only stand in the same place", () => {
  const changes = textChanges(
    passages("Start", "We ship on Friday with the old importer.", "End"),
    passages("Start", "Customers asked for dark mode, twice.", "End"),
  );
  expect(changes?.map(({ is }) => is)).toEqual(["removed", "added"]);
});

it("shows neighbouring edits as one, not word by word", () => {
  const changes = textChanges(
    passages("A player sees too much, or a save does not load."),
    passages("A player sees too much, or a loaded game plays on differently."),
  );
  expect(changes?.[0]?.parts).toEqual([
    { text: "A player sees too much, or a " },
    { text: "save does not load", is: "removed" },
    { text: "loaded game plays on differently", is: "added" },
    { text: "." },
  ]);
});

it("gives up on two different texts", () => {
  const many = (word: string) =>
    Array.from({ length: 1_500 }, (_, line) => ({ text: `${word} ${line}` }));
  expect(textChanges(many("one"), many("two"))).toBeNull();
});
