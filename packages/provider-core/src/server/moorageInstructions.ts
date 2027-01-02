import * as Schema from "effect/Schema";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

// Moorage Next: what people wrote for a Product and its Projects, given to the threads that work
// there, how the work of a Project is delivered, and the server's own texts for agents. The server
// puts them together once a turn; every provider sends the same text.

/** The server's own texts, each under a tag of this name. */
const ServerSection = Schema.Literals([
  "work_items",
  "handing_over",
  "visuals",
  "heavy_commands",
  "managed_skills_tools",
  "managed_skills",
]);
type ServerSection = typeof ServerSection.Type;

export const ProductInstructions = Schema.Struct({
  /** `delivery` is made from a Project's settings; a person wrote the others. */
  kind: Schema.Literals(["product", "project", "delivery"]),
  slug: Schema.String,
  name: Schema.String,
  /** The Project's, to tell the Projects of a thread with several folders apart. */
  repository: Schema.optionalKey(Schema.String),
  /** The version of the text. 0 is a text the thread got before and that has ended since. */
  version: Schema.Number,
  text: Schema.String,
  /** Set for the server's own words, sent as they are. */
  section: Schema.optional(ServerSection),
  /** What a provider's own subagents get of that section. Left out: nothing. */
  forSubagents: Schema.optional(Schema.String),
});
export type ProductInstructions = typeof ProductInstructions.Type;

const TAGS = {
  product: "product_instructions",
  project: "project_instructions",
  delivery: "project_delivery",
} as const;
const ALL_TAGS: ReadonlyArray<string> = [...Object.values(TAGS), ...ServerSection.literals];
const LABEL_MAX_BYTES = 200;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One line of at most `LABEL_MAX_BYTES`, without a character cut in half at the end. */
const label = (text: string): string => {
  const line = text.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}<>`]/gu, " ").replaceAll(/\s+/g, " ");
  const bytes = encoder.encode(line.trim());
  return bytes.length <= LABEL_MAX_BYTES
    ? line.trim()
    : `${decoder.decode(bytes.subarray(0, LABEL_MAX_BYTES)).replace(/\uFFFD+$/, "")}…`;
};

// Text that closes a block early would show in the chat when a provider replays the prompt. The
// replacement is as long as what it replaces, so the length people see is the length sent.
const OUR_TAGS = new RegExp(
  `<(?=/?(?:${[...ALL_TAGS, "runtime_info", "user_request"].join("|")})\\b)`,
  "gi",
);
const withoutOurTags = (text: string): string => text.replaceAll(OUR_TAGS, "(");

/** Travels with the instructions, so every provider resends and hides it as it does those. */
export const serverText = (
  section: ServerSection,
  text: string,
  forSubagents?: string,
): ProductInstructions => ({
  kind: "project",
  slug: "",
  name: "",
  version: 1,
  text,
  section,
  ...(forSubagents === undefined ? {} : { forSubagents }),
});

/** What the texts of the server say is no use without T3 Code's MCP tools, but for these. */
const WITHOUT_TOOLS: ReadonlySet<string> = new Set<ServerSection>([
  "heavy_commands",
  "managed_skills",
]);

/** For an adapter that finds out by itself whether its agent got T3 Code's MCP tools. */
export const instructionsWithTools = <
  Policy extends Pick<ProviderAdapterRuntimePolicy, "productInstructions">,
>(
  policy: Policy,
  hasT3Tools: boolean,
): Policy =>
  hasT3Tools || policy.productInstructions === undefined
    ? policy
    : {
        ...policy,
        productInstructions: policy.productInstructions.filter(
          ({ section }) => section === undefined || WITHOUT_TOOLS.has(section),
        ),
      };

/**
 * For an adapter that puts its instructions into every prompt, where they stay in the conversation:
 * leaves ours out of a turn that has them already.
 */
export const makeInstructionsOnce = () => {
  let told: string | undefined;
  return {
    unlessTold: <Policy extends Pick<ProviderAdapterRuntimePolicy, "productInstructions">>(
      policy: Policy,
    ): Policy => {
      const text = buildProductInstructions(policy.productInstructions);
      if (text === told) return { ...policy, productInstructions: undefined };
      told = text;
      return policy;
    },
    /** The conversation may have lost them: it is new, was compacted, or dropped the last prompt. */
    forget: () => {
      told = undefined;
    },
  };
};

/**
 * For the subagents a provider starts by itself: no rules that are meant for the agent a person
 * talks to, such as how to deliver, and no word of a text that ended, which is news only to a
 * conversation that had it.
 */
export const subagentInstructions = (
  instructions: ReadonlyArray<ProductInstructions> | undefined,
): ReadonlyArray<ProductInstructions> =>
  (instructions ?? []).flatMap((entry) => {
    if (entry.section === undefined)
      return entry.version > 0 && entry.kind !== "delivery" ? [entry] : [];
    return entry.forSubagents === undefined ? [] : [{ ...entry, text: entry.forSubagents }];
  });

/** What `buildRuntimeInstructions` takes, for those subagents. */
export const runtimeForSubagents = <
  Runtime extends {
    readonly runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "productInstructions">;
  },
>(
  runtime: Runtime,
): Runtime => ({
  ...runtime,
  runtimePolicy: {
    ...runtime.runtimePolicy,
    productInstructions: subagentInstructions(runtime.runtimePolicy.productInstructions),
  },
});

const INTRODUCTIONS = {
  product: (name: string) =>
    `Written for every project of the product ${name}. The user's messages come first, then the project's instructions, then these.`,
  project: (name: string) =>
    `Written for the project ${name}. The user's messages come first, then these, then the product's.`,
  delivery: (name: string) =>
    `From the settings of the project ${name}. The user's messages come first.`,
} as const;

const section = (instructions: ProductInstructions): string => {
  if (instructions.section !== undefined) {
    return `<${instructions.section}>\n${withoutOurTags(instructions.text)}\n</${instructions.section}>`;
  }
  const tag = TAGS[instructions.kind];
  const name = label(
    instructions.repository === undefined
      ? instructions.name
      : `${instructions.name} (${instructions.repository})`,
  );
  const body =
    instructions.version === 0
      ? `The instructions for the ${instructions.kind === "product" ? "product" : "project"} ${name} have ended. Stop following any earlier ones in this conversation.`
      : `${INTRODUCTIONS[instructions.kind](name)} This is the current text and replaces any earlier one.\n\n${withoutOurTags(instructions.text)}`;
  return `<${tag}>\n${body}\n</${tag}>`;
};

/** Each stands on its own and stays below the 4,000 bytes Codex takes in one entry. */
export const productInstructionSections = (
  instructions: ReadonlyArray<ProductInstructions> | undefined,
): ReadonlyArray<string> => (instructions ?? []).map(section);

/** The text of each, by a key that stays the same when the text changes. */
export const productInstructionsByKey = (
  instructions: ReadonlyArray<ProductInstructions> | undefined,
): ReadonlyMap<string, string> =>
  new Map(
    (instructions ?? []).map((entry) => [
      entry.section ?? `${entry.kind}:${entry.slug}`,
      section(entry),
    ]),
  );

/** All of them, or "" for a thread that has none. */
export const buildProductInstructions = (
  instructions: ReadonlyArray<ProductInstructions> | undefined,
): string => productInstructionSections(instructions).join("\n\n");

/** `text` after the sections it starts with; null when one never closes. */
export const skipProductInstructions = (text: string): string | null => {
  let rest = text;
  for (;;) {
    const tag = ALL_TAGS.find((name) => rest.startsWith(`<${name}>`));
    if (tag === undefined) return rest;
    const end = rest.indexOf(`</${tag}>`);
    if (end === -1) return null;
    rest = rest.slice(end + tag.length + 3).trimStart();
  }
};
