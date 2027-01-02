import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";

export interface SkillRisks {
  /** Web addresses the version it was made from does not name, each with the first file it is in. */
  readonly addresses: ReadonlyArray<{ readonly address: string; readonly path: string }>;
  /** New lines that download, install or run something from elsewhere. */
  readonly commands: ReadonlyArray<{ readonly line: string; readonly path: string }>;
}

const ADDRESS = /\bhttps?:\/\/[^\s<>"'`)\]}|\\]+/gi;
// Every repeat has an end: a file may be one line of a megabyte, and this runs in the server too.
const FETCHES = [
  /\b(?:curl|wget|aria2c|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|DownloadString|DownloadFile|urlretrieve)\b/i,
  /(?:^|[\s;&|(`"'])(?:iwr|irm|iex|Invoke-Expression)\s/i,
  /\b(?:npx|bunx|uvx|pipx|dlx)\s{1,8}\S/i,
  /\b(?:npm|pnpm|yarn|bun|deno|vp|pip3?|uv|poetry|conda|mamba|gem|bundle|cargo|go|dotnet|composer|brew|apt|apt-get|dnf|yum|pacman|apk|snap|flatpak|winget|choco|scoop|port)(?:\s{1,8}-\S{1,60}){0,8}\s{1,8}(?:install|i|add|get|-S\w{0,4})(?:\s|$)/i,
  /\b(?:git\s{1,8}clone|(?:docker|podman)\s{1,8}(?:run|pull)|chmod\s{1,8}\S{0,12}[+7]\S{0,12})\s/i,
  /\|\s{0,8}(?:sudo\s{1,8})?(?:ba|z|da|fi)?sh\b/i,
];
/** At most this many of each are listed. */
export const LISTED_SKILL_RISKS = 50;
const RISK_LINE_LENGTH = 240;
const cutRisk = (text: string) =>
  text.length > RISK_LINE_LENGTH ? `${text.slice(0, RISK_LINE_LENGTH)}…` : text;

const withoutSentenceEnd = (address: string): string => {
  let end = address.length;
  while (end > 0 && ".,;:!?*_".includes(address[end - 1]!)) end -= 1;
  return address.slice(0, end);
};
const addressesIn = (text: string): ReadonlyArray<string> =>
  (text.match(ADDRESS) ?? []).map(withoutSentenceEnd);

/**
 * What a person should read first in a suggestion. It only points at what is easy to find: nothing
 * found does not mean that the rest is safe, and no text may say so.
 */
export function newSkillRisks(
  before: ReadonlyArray<MoorageSkillFile>,
  after: ReadonlyArray<MoorageSkillFile>,
): SkillRisks {
  const knownAddresses = new Set(before.flatMap(({ text }) => addressesIn(text)));
  const knownLines = new Set(
    before.flatMap(({ text }) => text.split("\n").map((line) => line.trim())),
  );
  const addresses = new Map<string, string>();
  const commands = new Map<string, string>();
  for (const { path, text } of after) {
    for (const address of addressesIn(text))
      if (!knownAddresses.has(address) && !addresses.has(address)) addresses.set(address, path);
    for (const written of text.split("\n")) {
      const line = written.trim();
      if (line === "" || knownLines.has(line) || commands.has(line)) continue;
      if (FETCHES.some((pattern) => pattern.test(line))) commands.set(line, path);
    }
  }
  return {
    addresses: [...addresses]
      .slice(0, LISTED_SKILL_RISKS)
      .map(([address, path]) => ({ address: cutRisk(address), path })),
    commands: [...commands]
      .slice(0, LISTED_SKILL_RISKS)
      .map(([line, path]) => ({ line: cutRisk(line), path })),
  };
}
