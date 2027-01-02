import type { MoorageArtifactKind } from "@t3tools/contracts/moorageArtifacts";
import { MoorageNoteNode } from "@t3tools/contracts/moorageArtifacts";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { extractedTextPath } from "../../attachmentPaths.ts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import { forkParked } from "../../serverActivation.ts";
import * as MoorageDatabase from "../MoorageDatabase.ts";
import * as ArtifactStore from "./ArtifactStore.ts";
import { folded, textOfNote, textOfPage, tidyText, withShown } from "./artifactText.ts";

const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** An hour of failures; the next start goes on with what was not read. */
const RESTART = { schedule: Schedule.spaced("30 seconds"), times: 120 };

const decodeNote = Schema.decodeSync(Schema.fromJsonString(MoorageNoteNode));

interface UnreadRow {
  readonly number: number;
  readonly kind: MoorageArtifactKind;
  readonly revision: number;
  readonly words: string;
  readonly attachment_id: string | null;
  readonly note_json: string | null;
}

/**
 * Reads what artifacts say, one after the other in the background: after a start everything that
 * was never read, and then each one that is kept or changed.
 */
export const make = Effect.gen(function* () {
  const { sql } = yield* MoorageDatabase.MoorageDatabase;
  const store = yield* ArtifactStore.ArtifactStore;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;

  // Websites are many files, and a picture, a video or a sound says nothing that can be read here.
  const nextUnread = sql<UnreadRow>`
    SELECT a.number, a.kind, a.revision, a.words, a.attachment_id, n.note_json
    FROM artifacts a LEFT JOIN artifact_notes n ON n.number = a.number
    WHERE a.kind IN ('page', 'document', 'data', 'note', 'snap')
      AND NOT EXISTS (SELECT 1 FROM artifact_texts x WHERE x.number = a.number)
    ORDER BY a.number DESC
    LIMIT 1
  `.pipe(Effect.map(([row]) => row));

  /** What a page showed when it was drawn, which also has what its own script wrote. */
  const shownText = Effect.fnUntraced(function* (attachmentId: string | null) {
    const path =
      attachmentId === null
        ? null
        : resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId });
    return path === null
      ? ""
      : yield* fileSystem
          .readFileString(extractedTextPath(path))
          .pipe(Effect.orElseSucceed(() => ""));
  });

  const textOfFile = Effect.fnUntraced(function* ({ number, attachment_id }: UnreadRow) {
    const file = yield* store.fileOf(number);
    if (file === null || file.sizeBytes > MAX_FILE_BYTES) return "";
    const kind = filePreviewKind(file, { richDocuments: false });
    if (kind !== "html" && kind !== "markdown" && kind !== "text") return "";
    const content = yield* fileSystem.readFileString(file.path);
    if (kind !== "html") return content;
    return withShown(tidyText(textOfPage(content)), tidyText(yield* shownText(attachment_id)));
  });

  const read = Effect.fn("ArtifactTexts.read")(function* (row: UnreadRow) {
    const said =
      row.kind === "note"
        ? textOfNote(decodeNote(row.note_json ?? "{}"))
        : row.kind === "snap"
          ? row.words
          : yield* textOfFile(row).pipe(
              Effect.catchTags({
                PlatformError: (cause) =>
                  Effect.logWarning("Could not read what an artifact says", {
                    number: row.number,
                    cause,
                  }).pipe(Effect.as("")),
              }),
            );
    const text = tidyText(said);
    // Gone in the meantime, it has nothing to keep a text for; changed, it is read once more.
    yield* sql`
      INSERT OR REPLACE INTO artifact_texts (number, text, text_search)
      SELECT number, ${text}, ${folded(text)} FROM artifacts
      WHERE number = ${row.number} AND revision = ${row.revision}
    `;
  });

  /** Reads until nothing is left. Other work gets its turn between two artifacts. */
  const readAll = Effect.gen(function* () {
    let last: number | null = null;
    for (let row = yield* nextUnread; row !== undefined; row = yield* nextUnread) {
      yield* read(row);
      last = row.number;
      yield* Effect.yieldNow;
    }
    // Once for all of them: a search that is open may find more now.
    yield* store.commitChange(Effect.succeed([last, undefined]), { inLists: true });
  }).pipe(Effect.withSpan("ArtifactTexts.readAll"));

  return {
    nextUnread,
    read,
    readAll,
    follow: store.changes.pipe(Stream.runForEach(() => readAll)),
  };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { follow } = yield* make;
    yield* forkParked(
      follow.pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("Reading what artifacts say stopped; it starts again", { cause }),
        ),
        Effect.retry(RESTART),
        Effect.catch(() =>
          Effect.logError("New artifacts are found only by their titles until the next start"),
        ),
      ),
    );
  }),
);
