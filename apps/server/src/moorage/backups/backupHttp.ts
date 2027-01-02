import {
  MOORAGE_BACKUP_DATABASES,
  MOORAGE_BACKUP_PIECE_BYTES,
  MOORAGE_BACKUPS_ROUTE,
  type MoorageBackupAnswer,
  MoorageBackupId,
  MoorageBackupManifest,
} from "@t3tools/contracts/moorageBackups";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import { answerLink, NO_STORE, readBounded, refusal } from "../linkRoutes.ts";
import * as ReceivedBackups from "./ReceivedBackups.ts";

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(MoorageBackupManifest));
/** Each part becomes part of a path here, so only what these let through. */
const decodePiece = Schema.decodeUnknownEffect(
  Schema.Struct({
    mainServer: MoorageBackupManifest.fields.mainServer,
    id: MoorageBackupId,
    database: Schema.Literals(MOORAGE_BACKUP_DATABASES),
    from: Schema.FiniteFromString.pipe(Schema.decodeTo(NonNegativeInt)),
  }),
);
const MANIFEST_BYTES = 64 * 1024;
const STATUS = { "not-asked": 409, damaged: 400, "disk-full": 507, failed: 503 } as const;

const answer = (given: Effect.Effect<MoorageBackupAnswer, ReceivedBackups.BackupNotKeptError>) =>
  given.pipe(
    Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
    Effect.catchTags({
      BackupNotKeptError: (cause) =>
        Effect.logWarning("Did not keep a backup from a linked server", { cause }).pipe(
          Effect.as(refusal(STATUS[cause.reason], cause.reason)),
        ),
    }),
  );

const manifestRoute = (backups: ReceivedBackups.ReceivedBackups["Service"]) =>
  HttpRouter.add(
    "POST",
    MOORAGE_BACKUPS_ROUTE,
    answerLink(
      Effect.fnUntraced(function* ({ request }) {
        const text = yield* readBounded(request, request.text, MANIFEST_BYTES);
        if (Option.isNone(text)) return refusal(413, "too_large");
        const manifest = yield* decodeManifest(text.value).pipe(Effect.option);
        if (Option.isNone(manifest)) return refusal(400, "invalid_request");
        return yield* answer(backups.offer(manifest.value));
      }),
    ),
  );

const pieceRoute = (backups: ReceivedBackups.ReceivedBackups["Service"]) =>
  HttpRouter.add(
    "POST",
    `${MOORAGE_BACKUPS_ROUTE}/:mainServer/:id/:database/:from`,
    answerLink(
      Effect.fnUntraced(function* ({ request }) {
        const piece = yield* decodePiece(yield* HttpRouter.params).pipe(Effect.option);
        if (Option.isNone(piece)) return refusal(400, "invalid_request");
        const bytes = yield* readBounded(request, request.arrayBuffer, MOORAGE_BACKUP_PIECE_BYTES);
        if (Option.isNone(bytes)) return refusal(413, "too_large");
        return yield* answer(backups.add({ ...piece.value, bytes: new Uint8Array(bytes.value) }));
      }),
    ),
  );

/** Where a linked main server leaves its backups. */
export const layer = Layer.unwrap(
  Effect.map(ReceivedBackups.ReceivedBackups, (backups) =>
    Layer.merge(manifestRoute(backups), pieceRoute(backups)),
  ),
);
