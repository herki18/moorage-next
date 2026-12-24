import type { MoorageSkillFile, MoorageSkillScope } from "@t3tools/contracts/moorageSkills";

const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|py|ts|mts|js|mjs|cjs|rb|pl)$/i;

export function isLikelyExecutableScript(path: string, text: string): boolean {
  if (!path.startsWith("scripts/")) return false;
  return SCRIPT_EXTENSIONS.test(path) || text.startsWith("#!");
}

export interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
}

export function parseSkillFrontmatter(text: string): ParsedSkillFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match || match[1] === undefined) return {};
  let name: string | undefined;
  let description: string | undefined;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const colon = rawLine.indexOf(":");
    if (colon <= 0) continue;
    const key = rawLine.slice(0, colon).trim();
    const rawValue = rawLine.slice(colon + 1).trim();
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1)
        : rawValue;
    if (key === "name" && unquoted !== "") name = unquoted;
    if (key === "description" && unquoted !== "") description = unquoted;
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  };
}

export function syncFrontmatterName(text: string, nextName: string): string {
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
  if (!match || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return `---\nname: ${nextName}\n---\n\n${text}`;
  }
  const body = match[2];
  const lines = body.split(/\r?\n/);
  let replaced = false;
  const updatedLines = lines.map((line) => {
    if (!replaced && /^name\s*:/.test(line)) {
      replaced = true;
      return `name: ${nextName}`;
    }
    return line;
  });
  if (!replaced) updatedLines.unshift(`name: ${nextName}`);
  const rest = text.slice(match[0].length);
  return `${match[1]}${updatedLines.join("\n")}${match[3]}${rest}`;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds an uncompressed ZIP archive preserving `<skillName>/<path>` layout and Unix +x mode bits
 * so exported skill folders unzip cleanly with executable scripts intact.
 */
export function buildSkillZipBytes(
  skillName: string,
  files: ReadonlyArray<MoorageSkillFile>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Array<Uint8Array> = [];
  const centralParts: Array<Uint8Array> = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(`${skillName}/${file.path}`);
    const dataBytes = encoder.encode(file.text);
    const checksum = crc32(dataBytes);
    const mode = file.executable ? 0o100755 : 0o100644;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, 0, true);
    localView.setUint16(12, 0x5421, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, dataBytes.length, true);
    localView.setUint32(22, dataBytes.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, (3 << 8) | 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, 0, true);
    centralView.setUint16(14, 0x5421, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, dataBytes.length, true);
    centralView.setUint32(24, dataBytes.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, (mode << 16) >>> 0, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, dataBytes);
    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const endRecord = new Uint8Array(22);
  const endView = new DataView(endRecord.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true);

  const totalLength = offset + centralSize + endRecord.length;
  const archive = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, endRecord]) {
    archive.set(part, cursor);
    cursor += part.length;
  }
  return archive;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
}

export function downloadSkillZip(
  skillName: string,
  rev: number,
  files: ReadonlyArray<MoorageSkillFile>,
): void {
  const bytes = buildSkillZipBytes(skillName, files);
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  triggerBlobDownload(new Blob([buffer], { type: "application/zip" }), `${skillName}-v${rev}.zip`);
}

export function downloadSkillJson(input: {
  readonly name: string;
  readonly rev: number;
  readonly scope: MoorageSkillScope;
  readonly description: string;
  readonly files: ReadonlyArray<MoorageSkillFile>;
}): void {
  const json = JSON.stringify(
    {
      format: "moorage-skill-bundle",
      version: 1,
      name: input.name,
      rev: input.rev,
      scope: input.scope,
      description: input.description,
      files: input.files,
    },
    null,
    2,
  );
  triggerBlobDownload(
    new Blob([json], { type: "application/json" }),
    `${input.name}-v${input.rev}.skill.json`,
  );
}
