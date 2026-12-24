import type { MoorageSkillBinary } from "@t3tools/contracts/moorageSkills";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { imageMimeType, imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Base64 from "effect/encoding/Base64";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../components/ui/AppText";
import { Button } from "../components/ui/Button";
import { FilePreviewModal, type FilePreviewSource } from "../components/ui/FilePreviewModal";
import { ThreadMarkdownImageView } from "../features/threads/ThreadMarkdownImage";
import { skillFileKind } from "./skillFileKind";
import { useSkillFileContent } from "./skillsServer";

function SkillPicture({
  path,
  digest,
  caption,
}: {
  readonly path: string;
  readonly digest: string;
  readonly caption: string;
}) {
  const gt = useGT();
  const { data, error, refresh } = useSkillFileContent(digest);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  // The bytes say what it is: a file can have any name.
  const mimeType = data === null ? null : imageMimeTypeFromBytes(data.data);
  const uri =
    data === null || mimeType === null
      ? null
      : `data:${mimeType};base64,${Base64.encode(data.data)}`;
  if (data === null && error !== null)
    return (
      <View className="items-start gap-2">
        <Text className="text-xs text-foreground-muted">{caption}</Text>
        <Text className="text-xs text-danger-foreground">{error}</Text>
        <Button label={gt`Try again`} size="compact" onPress={refresh} />
      </View>
    );
  return (
    <>
      <ThreadMarkdownImageView
        uri={uri}
        sourceKey={digest}
        cacheKey={digest}
        unavailable={data !== null && mimeType === null}
        alt={caption}
        onPressPreview={(source) => setPreview({ ...source, name: path })}
      />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </>
  );
}

/** A file that is not text: the picture, or of anything else what it is, and its size. */
export function SkillBinaryFile({
  path,
  binary,
  side,
}: {
  readonly path: string;
  readonly binary: MoorageSkillBinary;
  /** Where two of them are compared, which one this is. */
  readonly side?: string;
}) {
  const m = useMessages();
  const caption = [
    ...(side === undefined ? [] : [side]),
    m(skillFileKind(path, binary)),
    formatBytes(binary.bytes),
  ].join(" · ");
  return imageMimeType({ name: path, mimeType: "" }) === null ? (
    <Text className="text-xs text-foreground-muted">{caption}</Text>
  ) : (
    <SkillPicture key={binary.digest} path={path} digest={binary.digest} caption={caption} />
  );
}
