import { describe, expect, it } from "vite-plus/test";

import { splitPromptIntoComposerSegments } from "./composerEditor/mentions.ts";
import {
  continueComposerTrigger,
  resolveActiveComposerTrigger,
} from "./composerEditor/triggerContinuation.ts";
import {
  collectModelMentionsAndDelegations,
  type DelegateTarget,
  detectDelegateTrigger,
  formatDelegation,
  matchDelegateTargets,
  modelMentionAndDelegationSources,
  modelMentionsToPlainText,
  parseDelegation,
  usualEffort,
  withRecentDelegation,
} from "./moorageDelegation.ts";

const work = {
  count: 5,
  instanceId: "work_2",
  model: "claude-opus-5-6",
  effort: "high",
};

describe("the text of a delegation", () => {
  it("reads back what it writes, with and without an effort", () => {
    const text = formatDelegation(work);
    expect(text).toBe("5 × model:work_2/claude-opus-5-6 effort:high");
    expect(parseDelegation(text)).toEqual(work);
    const plain = { ...work, count: 12, effort: null };
    expect(parseDelegation(formatDelegation(plain))).toEqual(plain);
  });

  it("spans the count and effort inside a sentence, and leaves the punctuation after it", () => {
    const written = formatDelegation(work);
    const [found] = collectModelMentionsAndDelegations(`Ask (${written}), then stop.`);
    expect(found?.source).toBe(written);
  });

  it("is one chip in the message box", () => {
    const written = formatDelegation(work);
    expect(splitPromptIntoComposerSegments(`Use ${written} now`)).toEqual([
      { type: "text", text: "Use " },
      expect.objectContaining({ type: "model", source: written }),
      { type: "text", text: " now" },
    ]);
  });

  it("stays as typed in a code block when shown as one line", () => {
    const written = formatDelegation(work);
    const block = `\`\`\`\n${written}\n\`\`\``;
    expect(modelMentionsToPlainText(`${written}\n${block}`, () => "Opus")).toBe(`Opus\n${block}`);
  });

  it("may end in a curly quote, which stays text unless a model has it in its name", () => {
    const written = formatDelegation({ ...work, effort: null });
    expect(modelMentionAndDelegationSources(`Hand “it to ${written}” now`)).toEqual([
      written,
      `${written}”`,
    ]);
    expect(
      modelMentionsToPlainText(`Hand “it to ${written}” now`, (source) =>
        source === written ? "Opus" : undefined,
      ),
    ).toBe("Hand “it to Opus” now");
  });

  it.each([
    "5 model:work_2/claude-opus-5-6",
    "model:work_2/claude-opus-5-6 effort:high",
    "215 × model:work_2/claude-opus-5-6",
  ])("leaves %j an ordinary model mention", (text) => {
    expect(collectModelMentionsAndDelegations(text)).toEqual([
      expect.objectContaining({ source: "model:work_2/claude-opus-5-6" }),
    ]);
  });
});

describe("detectDelegateTrigger", () => {
  const at = (text: string) => detectDelegateTrigger(text, text.length);

  it("stays open over the words typed after the command, also inside a sentence", () => {
    expect(at("Use /delegate 5 opus high")).toEqual({
      kind: "slash-command",
      query: "delegate 5 opus high",
      rangeStart: 4,
      rangeEnd: 25,
    });
    expect(at("first line\n/delegate ")).toMatchObject({ rangeStart: 11, rangeEnd: 21 });
  });

  it("stays the open menu of a composer while its words are typed", () => {
    const text = "Use /delegate 5 opus";
    const cursor = text.length;
    const open = continueComposerTrigger({ previous: null, text, cursor });
    expect(open).toMatchObject({ kind: "slash-command", query: "delegate 5 opus" });
    expect(resolveActiveComposerTrigger(open, text, cursor)).toEqual(open);
  });

  it.each([
    "/delegate",
    "path/delegate 5",
    "/delegated 5",
    "/delegate 5 opus\nand then",
    "/delegate is the command that hands work to helpers",
  ])("is closed for %j", (text) => {
    expect(at(text)).toBeNull();
  });
});

describe("matchDelegateTargets", () => {
  const efforts = ["low", "medium", "high", "xhigh"].map((id) => ({
    id,
    label: id === "xhigh" ? "Extra High" : id[0]!.toUpperCase() + id.slice(1),
  }));
  const target = (
    instanceId: string,
    model: string,
    names: ReadonlyArray<string>,
    extra: Partial<DelegateTarget> = {},
  ): DelegateTarget => ({
    instanceId,
    model,
    names: [model, ...names],
    efforts,
    defaultEffort: "medium",
    isAny: false,
    isOwn: false,
    isOut: false,
    ...extra,
  });
  const targets = [
    target("own", "claude-opus-5-6", ["Opus 5.6", "Claude", "first.own"], { isOwn: true }),
    target("second", "claude-opus-5-6", ["Opus 5.6", "Claude", "second78"]),
    target("second", "claude-fable-5-2", ["Fable 5.2", "Claude", "second78"]),
    target("any-claudeAgent", "claude-opus-5-6", ["Opus 5.6", "Claude", "any"], { isAny: true }),
    target("codex", "gpt-6.3-astra", ["GPT-6.3 Astra", "Codex", "third77"], {
      efforts: [...efforts, { id: "ultra", label: "Ultra" }],
    }),
  ];
  const texts = (query: string, recent: Parameters<typeof withRecentDelegation>[0] = []) =>
    matchDelegateTargets({ query, targets, recent }).map(({ delegation }) =>
      formatDelegation(delegation),
    );

  it("takes the count, model and effort in any order, any account first and the own one last", () => {
    const expected = [
      "5 × model:any-claudeAgent/claude-opus-5-6 effort:high",
      "5 × model:second/claude-opus-5-6 effort:high",
      "5 × model:own/claude-opus-5-6 effort:high",
    ];
    expect(texts("5 opus high")).toEqual(expected);
    expect(texts("HIGH opus 5")).toEqual(expected);
    expect(texts("5x opus hi")).toEqual(expected);
  });

  it("narrows to an account by the start of its name or the number it ends in", () => {
    expect(texts("opus second78")).toEqual(["1 × model:second/claude-opus-5-6 effort:medium"]);
    expect(texts("3 fable 78 extra high")).toEqual([
      "3 × model:second/claude-fable-5-2 effort:xhigh",
    ]);
  });

  it("offers an effort only where the model has it", () => {
    expect(texts("ultra")).toEqual(["1 × model:codex/gpt-6.3-astra effort:ultra"]);
    expect(texts("opus ultra")).toEqual([]);
  });

  it("starts from the last choice, and keeps its effort for the same model elsewhere", () => {
    const recent = withRecentDelegation([], { ...work, instanceId: "second", effort: "xhigh" });
    expect(texts("", recent)[0]).toBe("5 × model:second/claude-opus-5-6 effort:xhigh");
    expect(texts("2 opus any", recent)).toEqual([
      "2 × model:any-claudeAgent/claude-opus-5-6 effort:xhigh",
    ]);
  });

  it("puts what has no room behind everything else, even when it was used last", () => {
    const out = targets.map((each) =>
      each.instanceId === "second" ? { ...each, isOut: true } : each,
    );
    const recent = [{ ...work, instanceId: "second" }];
    expect(
      matchDelegateTargets({ query: "opus", targets: out, recent }).map(
        ({ target: { instanceId } }) => instanceId,
      ),
    ).toEqual(["any-claudeAgent", "own", "second"]);
  });

  it("falls back to the default when the last effort does not exist on the model", () => {
    expect(usualEffort(targets[0]!, [{ ...work, effort: "ultra" }])).toBe("medium");
  });
});
