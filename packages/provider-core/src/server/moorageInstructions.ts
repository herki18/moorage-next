import * as Schema from "effect/Schema";

// Moorage Next: what people wrote for a Product and its Projects, given to the threads that work
// there. The server finds it once a turn; every provider sends the same text.

export const ProductInstructions = Schema.Struct({
  kind: Schema.Literals(["product", "project"]),
  slug: Schema.String,
  name: Schema.String,
  /** The Project's, to tell the Projects of a thread with several folders apart. */
  repository: Schema.optionalKey(Schema.String),
  /** The version of the text. 0 is a text the thread got before and that has ended since. */
  version: Schema.Number,
  text: Schema.String,
  /** The server's own words about the thread's managed skills, sent as they are. */
  managedSkills: Schema.optional(Schema.Literal(true)),
});
export type ProductInstructions = typeof ProductInstructions.Type;

const TAGS = {
  product: "product_instructions",
  project: "project_instructions",
  managedSkills: "managed_skills",
} as const;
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
const withoutOurTags = (text: string): string =>
  text.replaceAll(
    /<(?=\/?(?:product_instructions|project_instructions|managed_skills|runtime_info|user_request)\b)/gi,
    "(",
  );

/** Travels with the instructions, so every provider resends and hides it as it does those. */
export const managedSkillsText = (text: string): ProductInstructions => ({
  kind: "project",
  slug: "",
  name: "",
  version: 1,
  text,
  managedSkills: true,
});

const section = (instructions: ProductInstructions): string => {
  if (instructions.managedSkills === true) {
    return `<${TAGS.managedSkills}>\n${withoutOurTags(instructions.text)}\n</${TAGS.managedSkills}>`;
  }
  const tag = TAGS[instructions.kind];
  const name = label(
    instructions.repository === undefined
      ? instructions.name
      : `${instructions.name} (${instructions.repository})`,
  );
  const body =
    instructions.version === 0
      ? `The instructions for the ${instructions.kind} ${name} have ended. Stop following any earlier ones in this conversation.`
      : `${
          instructions.kind === "product"
            ? `Written for every project of the product ${name}. The user's messages come first, then the project's instructions, then these.`
            : `Written for the project ${name}. The user's messages come first, then these, then the product's.`
        } This is the current text and replaces any earlier one.\n\n${withoutOurTags(instructions.text)}`;
  return `<${tag}>\n${body}\n</${tag}>`;
};

/** Each stands on its own and stays below the 4,000 bytes Codex takes in one entry. */
export const productInstructionSections = (
  instructions: ReadonlyArray<ProductInstructions> | undefined,
): ReadonlyArray<string> => (instructions ?? []).map(section);

/** All of them, or "" for a thread that has none. */
export const buildProductInstructions = (
  instructions: ReadonlyArray<ProductInstructions> | undefined,
): string => productInstructionSections(instructions).join("\n\n");

/** `text` after the sections it starts with; null when one never closes. */
export const skipProductInstructions = (text: string): string | null => {
  let rest = text;
  for (;;) {
    const tag = Object.values(TAGS).find((name) => rest.startsWith(`<${name}>`));
    if (tag === undefined) return rest;
    const end = rest.indexOf(`</${tag}>`);
    if (end === -1) return null;
    rest = rest.slice(end + tag.length + 3).trimStart();
  }
};
