import type { MoorageSkillFile } from "@t3tools/contracts/moorageSkills";
import { T, useGT } from "gt-react";
import { DownloadIcon, FileIcon, ReplaceIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "~/components/ui/button";
import { formatBytes } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { downloadSkillFile } from "./bundleHelpers";
import { useSkillFileData } from "./data";
import { fileEnding, pictureType } from "./skillContent";

type NotText = Pick<MoorageSkillFile, "path"> & {
  readonly binary: NonNullable<MoorageSkillFile["binary"]>;
};

function LoadedPicture({
  data,
  type,
  alt,
  className,
}: {
  readonly data: Uint8Array;
  readonly type: string;
  readonly alt: string;
  readonly className: string;
}) {
  const gt = useGT();
  const [src, setSrc] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the browser keeps the picture until its address is released
  useEffect(() => {
    const url = URL.createObjectURL(new Blob([data as BlobPart], { type }));
    // oxlint-disable-next-line react/set-state-in-effect -- the address exists only once it is made here
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [data, type]);
  if (broken)
    return (
      <p className="text-xs text-muted-foreground">{gt`This picture can't be shown. It may be damaged.`}</p>
    );
  return src === null ? null : (
    <img
      src={src}
      alt={alt}
      onError={() => setBroken(true)}
      className={cn("max-w-full rounded-md border bg-muted/30 object-contain", className)}
    />
  );
}

/** A picture of a skill; nothing for a file of another kind. */
export function SkillPicture({
  file: { path, binary },
  className,
}: {
  readonly file: NotText;
  readonly className: string;
}) {
  const gt = useGT();
  const type = pictureType(path);
  const { data, error } = useSkillFileData(type === null ? null : binary);
  if (type === null) return null;
  if (data !== null)
    return (
      <LoadedPicture
        key={`${binary.digest}:${type}`}
        data={data}
        type={type}
        alt={path}
        className={className}
      />
    );
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {error === null ? gt`Loading the picture…` : gt`The picture could not be loaded.`}
    </p>
  );
}

/** What the editor shows for a file that is not text. */
export function SkillFileNotText({
  file,
  onReplace,
}: {
  readonly file: MoorageSkillFile & NotText;
  /** Left out for someone who can't edit. */
  readonly onReplace?: (() => void) | undefined;
}) {
  const gt = useGT();
  const ending = fileEnding(file.path).toUpperCase();
  const isPicture = pictureType(file.path) !== null;
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center gap-4 overflow-auto scrollbar-gutter-both p-6">
      {isPicture ? (
        <SkillPicture file={file} className="max-h-[60dvh]" />
      ) : (
        <FileIcon aria-hidden className="mt-8 size-10 shrink-0 text-muted-foreground" />
      )}
      <div className="flex flex-col items-center gap-1 text-center">
        <p className="text-sm">
          {ending === "" ? gt`File without a known kind` : gt`${{ kind: ending }} file`},{" "}
          <span className="tabular-nums">{formatBytes(file.binary.bytes)}</span>
        </p>
        {isPicture ? null : (
          <p className="text-xs text-muted-foreground">
            <T>It is not text, so it can't be shown here.</T>
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        {onReplace ? (
          <Button size="sm" variant="outline" onClick={onReplace}>
            <ReplaceIcon />
            {gt`Replace…`}
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={() => void downloadSkillFile(file)}>
          <DownloadIcon />
          {gt`Download`}
        </Button>
      </div>
    </div>
  );
}
