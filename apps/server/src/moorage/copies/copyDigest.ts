// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash text and bytes already in memory synchronously, on either end of a link.
import * as NodeCrypto from "node:crypto";

/** Names a copy's text, or a blob, at both ends of a link. */
export const copyDigest = (content: string | Uint8Array): string =>
  NodeCrypto.hash("sha256", content, "hex");
