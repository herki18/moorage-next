import type { MoorageSkillBinary } from "@t3tools/contracts/moorageSkills";
import { mediaKindFromPath } from "@t3tools/shared/mediaPreview";
import { isSkillScript } from "@t3tools/shared/moorageSkillBundle";
import { msg, type Msg } from "gt-react-native";

const PICTURE = msg({ context: "kind of file" })`Picture`;
const MEDIA = {
  image: PICTURE,
  video: msg({ context: "kind of file" })`Video`,
  audio: msg({ context: "kind of file" })`Audio`,
};
const KINDS: ReadonlyArray<readonly [RegExp, string | Msg]> = [
  [/\.(?:ttf|ttc|otf|woff2?|eot)$/i, msg({ context: "kind of file" })`Font`],
  [/\.pdf$/i, "PDF"],
  [/\.(?:do[ct][xm]?|odt|pages)$/i, msg({ context: "kind of file" })`Document`],
  [/\.(?:xl[st][xmb]?|ods|numbers)$/i, msg({ context: "kind of file" })`Spreadsheet`],
  [/\.(?:p[op]t[xm]?|odp)$/i, msg({ context: "kind of file" })`Presentation`],
  [/\.(?:zip|tar|t?gz|bz2|xz|7z|rar)$/i, msg({ context: "kind of file" })`Archive`],
];

/** What a file that is not text is, going by its name. */
export function skillFileKind(path: string, binary: MoorageSkillBinary): string | Msg {
  const known = KINDS.find(([pattern]) => pattern.test(path));
  if (known !== undefined) return known[1];
  const media = mediaKindFromPath(path);
  if (media !== null) return MEDIA[media];
  return isSkillScript({ path, text: "", executable: false, binary })
    ? msg({ context: "kind of file" })`Program`
    : msg("Not text");
}
