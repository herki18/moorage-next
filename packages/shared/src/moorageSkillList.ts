/** What of a skill agents other than Claude see before they read it. The server and the editor use it. */

/** The least room a description gets, whatever else is in the list. */
const SKILL_DESCRIPTION_SURE_LENGTH = 160;
const DESCRIPTION_LENGTHS = [480, 320, 220, SKILL_DESCRIPTION_SURE_LENGTH];
/** The text around the list stays under what is left of Codex's 4,000 bytes for one entry. */
export const SKILL_LIST_MAX_BYTES = 2_350;

const WHEN =
  /\b(?:(?:always |only )?(?:use|load|read|run|apply|consult) (?:this|it|the skill|this skill)?\s?(?:proactively |only |also )?(?:when|whenever|if|before|after|for|to|on|any time|every time)|triggers?(?: on| when|s)|when (?:the user|someone|asked|you))\b/i;

const HIDES_SKILLS: ReadonlySet<string> = new Set(["claudeAgent", "codex", "opencode"]);
/** Whether T3 Code can keep one skill from this agent. The others go on seeing all they have. */
export const canHideSkills = (driver: string): boolean => HIDES_SKILLS.has(driver);

const OBEYS_DISABLED_SKILLS: ReadonlySet<string> = new Set([
  ...HIDES_SKILLS,
  "cursor",
  "githubCopilot",
]);
/** Whether an agent goes without the skills in the `disabledSkills` setting. */
export const obeysDisabledSkills = (driver: string): boolean => OBEYS_DISABLED_SKILLS.has(driver);

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;
const cut = (text: string, length: number) =>
  text.length <= length
    ? text
    : `${text
        .slice(0, length - 1)
        .replace(/\s+\S{0,20}$/, "")
        .trimEnd()}…`;

/** In one line and at most `length` long. A long one keeps the part that says when to use the skill. */
export function skillDescriptionForAgents(
  description: string,
  length = SKILL_DESCRIPTION_SURE_LENGTH,
): string {
  const line = description.replace(/\s+/g, " ").trim();
  const when = line.length <= length ? 0 : (WHEN.exec(line)?.index ?? 0);
  const what = cut(line.slice(0, when).trim(), Math.floor(length * 0.45));
  // When it starts early, the plain start of the text holds it already.
  return when <= what.length
    ? cut(line, length)
    : `${what} ${cut(line.slice(when), length - what.length - 1)}`;
}

export interface ListedSkill {
  readonly name: string;
  readonly description: string;
  readonly rev: number;
  readonly scope: "project" | "product" | "shared";
}

export interface SkillList {
  readonly lines: ReadonlyArray<string>;
  /** Those without a line of their own, which agents know by name at most. */
  readonly left: ReadonlyArray<string>;
}

const SCOPES = ["project", "product", "shared"] as const;

/** A Project's own skills first, with as much of each description as there is room for. */
export function listSkillsForAgents(skills: ReadonlyArray<ListedSkill>): SkillList {
  const sorted = [...skills].sort(
    (left, right) =>
      SCOPES.indexOf(left.scope) - SCOPES.indexOf(right.scope) ||
      (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
  );
  const linesOf = (length: number) =>
    sorted.map(
      ({ name, description, rev }) =>
        `- \`${name}\` (v${rev}): ${skillDescriptionForAgents(description, length)}`,
    );
  const fits = (lines: ReadonlyArray<string>) =>
    byteLength(lines.join("\n")) <= SKILL_LIST_MAX_BYTES;
  const whole = DESCRIPTION_LENGTHS.map(linesOf).find(fits);
  if (whole !== undefined) return { lines: whole, left: [] };

  const lines = linesOf(SKILL_DESCRIPTION_SURE_LENGTH);
  let count = lines.length - 1;
  const withRest = () => {
    const left = sorted.slice(count).map(({ name }) => name);
    return [...lines.slice(0, count), namesLine(left)];
  };
  while (count > 0 && !fits(withRest())) count -= 1;
  return { lines: withRest(), left: sorted.slice(count).map(({ name }) => name) };
}

/** At most a fifth of the room, so that names do not push out descriptions. */
function namesLine(names: ReadonlyArray<string>): string {
  const room = SKILL_LIST_MAX_BYTES / 5;
  let named = names.length;
  const line = () => {
    const more = names.length - named;
    const list = names.slice(0, named).map((name) => `\`${name}\``);
    return `- also ${[...list, ...(more === 0 ? [] : [`${more} more`])].join(", ")}: \`skill_list\` says what they are for`;
  };
  while (named > 0 && byteLength(line()) > room) named -= 1;
  return line();
}
