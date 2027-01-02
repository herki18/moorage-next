import type {
  MoorageSkillBinary,
  MoorageSkillFile,
  MoorageSkillFileChange,
  MoorageSkillFileInput,
} from "@t3tools/contracts/moorageSkills";
import { normalizeSkillText, skillTextOf } from "@t3tools/shared/moorageSkillBundle";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export type SkillContent = Pick<MoorageSkillFile, "text" | "binary">;

/**
 * Content that is not text and not on the server yet, held as long as a file still has this very
 * `binary`. So copies of a file must carry the object along and not make a new one.
 */
const unsent = new WeakMap<MoorageSkillBinary, Uint8Array>();

export const unsentData = (binary: MoorageSkillBinary): Uint8Array | undefined =>
  unsent.get(binary);

export function skillContentOf(path: string, bytes: Uint8Array): SkillContent {
  const text = skillTextOf(bytes);
  if (text !== null) return { text: normalizeSkillText(path, text) };
  const binary = { digest: bytesToHex(sha256(bytes)), bytes: bytes.byteLength };
  unsent.set(binary, bytes);
  return { text: "", binary };
}

/** The file as it is sent: with its content where the server does not have that yet. */
export function skillFileInput(file: MoorageSkillFile): MoorageSkillFileInput {
  const data = file.binary && unsent.get(file.binary);
  return data === undefined ? file : { path: file.path, data, executable: file.executable };
}

export function skillChangeInput(change: MoorageSkillFileChange): MoorageSkillFileChange {
  const data = "binary" in change ? unsent.get(change.binary) : undefined;
  if (data === undefined || !("binary" in change)) return change;
  const { binary: _sentWhole, ...rest } = change;
  return { ...rest, data };
}

const encoder = new TextEncoder();
export const skillContentBytes = ({ text, binary }: SkillContent): number =>
  binary?.bytes ?? encoder.encode(text).byteLength;

const PICTURES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

/** The ending of a file's name in small letters, empty without one. */
export const fileEnding = (path: string): string =>
  /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";

/** The type to show a file as a picture with; null for all that is shown another way. */
export const pictureType = (path: string): string | null => PICTURES[fileEnding(path)] ?? null;
