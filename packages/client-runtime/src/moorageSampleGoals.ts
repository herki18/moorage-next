/** The Goals of a made-up Product. */
import type { Goal, GoalReading } from "./moorageWorkShapes.ts";

/** One reading a week, oldest first; the last one was taken `hoursAgo`. */
export const weekly = (
  hoursAgo: number,
  ...values: ReadonlyArray<number>
): ReadonlyArray<GoalReading> =>
  values.map((value, index) => ({
    hoursAgo: hoursAgo + (values.length - 1 - index) * 168,
    value,
  }));

export const WAYFARER_GOALS: ReadonlyArray<Goal> = [
  {
    key: "151",
    name: "Trips open fast",
    why: "People open a trip while walking, and put the phone away when nothing shows.",
    measure: {
      kind: "number",
      target: 1,
      good: "under",
      unit: " s",
      source: "by opening a trip with a thousand photos on a three-year-old phone",
      readings: weekly(5, 1.9, 1.8, 1.9, 1.9, 2, 1.9, 1.9, 1.3, 1.4, 1.4),
    },
    events: [
      {
        kind: "target",
        by: "Robin",
        hoursAgo: 700,
        target: { was: "under 2 s", now: "under 1 s" },
        words: "Two seconds still feels like waiting.",
      },
      { kind: "set", by: "Robin", hoursAgo: 1600, thread: "Trips without signal" },
    ],
  },
  {
    key: "152",
    name: "Friends look at shared trips",
    why: "Somebody who opens a friend's trip often plans the next one here.",
    measure: {
      kind: "number",
      target: 20_000,
      good: "over",
      unit: " visits a week",
      source: "by counting how often a shared trip was opened in the last seven days",
      readings: weekly(
        9,
        11_240,
        11_900,
        12_450,
        12_180,
        13_020,
        14_760,
        16_900,
        18_350,
        21_480,
        23_715,
      ),
    },
    events: [
      {
        kind: "target",
        by: "Robin",
        hoursAgo: 620,
        target: { was: "over 12,500 visits a week", now: "over 20,000 visits a week" },
        words: "Sharing without an account should bring many more people.",
      },
      { kind: "set", by: "Robin", hoursAgo: 1580, thread: "Sharing without accounts" },
    ],
  },
  {
    key: "153",
    name: "A trip fits on one printed page",
    why: "Some people carry their trip on paper.",
    retired: true,
    measure: {
      kind: "by-hand",
      checks: [
        { hoursAgo: 1900, by: "Robin", good: true, words: "A week by the sea fits on one page." },
      ],
    },
    events: [
      { kind: "retired", by: "Robin", hoursAgo: 1500, words: "Nobody prints trips any more." },
      { kind: "set", by: "Robin", hoursAgo: 2600 },
    ],
  },
];
