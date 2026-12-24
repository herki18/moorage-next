export interface SkillLinkTarget {
  readonly owner: string;
  readonly name: string;
  /** What follows `/tree/` or `/blob/`: a ref and a path, whose border only the repository's refs tell. */
  readonly rest: ReadonlyArray<string>;
  /** The link names a file, not a folder. */
  readonly file: boolean;
}

const OWNER = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const REPOSITORY = /^[a-z0-9_.-]{1,100}$/i;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function targetOf(
  owner: string | undefined,
  repository: string | undefined,
  rest: ReadonlyArray<string>,
  file: boolean,
): SkillLinkTarget | null {
  const name = repository?.replace(/\.git$/i, "") ?? "";
  if (owner === undefined || !OWNER.test(owner)) return null;
  if (!REPOSITORY.test(name) || /^\.+$/.test(name)) return null;
  return { owner, name, rest, file };
}

function segmentsOf(pathname: string): ReadonlyArray<string> | null {
  try {
    const segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    return segments.some((segment) => CONTROL_CHARACTER.test(segment)) ? null : segments;
  } catch {
    return null;
  }
}

/** Reads the ways people write a repository, folder or file on github.com; null for anything else. */
export function parseSkillLink(link: string): SkillLinkTarget | null {
  const text = link.trim();
  const short = /^([^/\s:@]+)\/([^/\s:]+)$/.exec(text);
  if (short && !/^(?:www\.)?github\.com$/i.test(short[1]!))
    return targetOf(short[1], short[2], [], false);

  const address = /^git@github\.com:/i.test(text)
    ? text.replace(/^git@github\.com:/i, "https://github.com/")
    : /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
      ? text
      : `https://${text}`;
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol) || url.port !== "") return null;
  const segments = segmentsOf(url.pathname);
  if (segments === null) return null;
  const [owner, name, view, ...rest] = segments;

  const host = url.hostname.toLowerCase();
  if (host === "raw.githubusercontent.com")
    return segments.length < 4 ? null : targetOf(owner, name, segments.slice(2), true);
  if (host !== "github.com" && host !== "www.github.com") return null;
  if (view === undefined) return targetOf(owner, name, [], false);
  if (rest.length === 0 || (view !== "tree" && view !== "blob" && view !== "raw")) return null;
  return targetOf(owner, name, rest, view !== "tree");
}
