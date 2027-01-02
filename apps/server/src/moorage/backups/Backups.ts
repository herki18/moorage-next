import { EnvironmentId, NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  MOORAGE_BACKUP_AWAY_MS,
  MOORAGE_BACKUP_PIECE_BYTES,
  MOORAGE_BACKUPS_ROUTE,
  MoorageBackupAnswer,
  MoorageBackupManifest,
  MoorageBackupSendProblem,
  type MoorageBackupStatus,
} from "@t3tools/contracts/moorageBackups";
import type { PeerLinkError, PeerLinkSummary } from "@t3tools/contracts/peerLink";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked } from "../../serverActivation.ts";
import { makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import { makePostOverLink } from "../postOverLink.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { storedPeerLinks } from "../storedPeerLinks.ts";
import * as BackupSets from "./BackupSets.ts";

/** The daily backup of the main server's lists, here and on one linked computer. */
export class Backups extends Context.Service<
  Backups,
  {
    /** What is kept and what went wrong. Asks no other computer. */
    readonly status: Effect.Effect<MoorageBackupStatus, PeerLinkError>;
  }
>()("t3/moorage/backups/Backups") {}

/** Long after the server is ready, so that nothing at its start waits for a backup. */
const FIRST_LOOK = Duration.minutes(2);
/** Also how long after it is back a linked computer gets what it missed. */
const ROUND = Duration.minutes(5);
const DAY_MS = Duration.toMillis(Duration.days(1));
/** After a try that failed for another reason than that the computer is away. */
const AGAIN_AFTER_MS = Duration.toMillis(Duration.hours(1));

/**
 * The computers that may get the backups, in the order they are tried: the one that has them
 * already, then the others by name. `sendIfDue` goes on to the next when one can't take it.
 */
const receiversOf = (links: ReadonlyArray<PeerLinkSummary>, chosen: EnvironmentId | undefined) =>
  links
    .filter(({ access }) => access === "full-access")
    .toSorted(
      (a, b) =>
        Number(b.environmentId === chosen) - Number(a.environmentId === chosen) ||
        a.label.localeCompare(b.label),
    );

/** The linked computer that has the backups. It outlasts a restart. */
const Receiver = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  id: MoorageBackupManifest.fields.id,
  takenAt: NonNegativeInt,
  folder: Schema.String,
});
type Receiver = typeof Receiver.Type;
const ReceiverJson = Schema.fromJsonString(Receiver);
const encodeReceiver = Schema.encodeEffect(ReceiverJson);
const decodeReceiver = Schema.decodeEffect(ReceiverJson);

class BackupNotSentError extends Schema.TaggedError<BackupNotSentError>()("BackupNotSentError", {
  reason: MoorageBackupSendProblem,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
const notSent = (reason: MoorageBackupSendProblem, cause?: unknown) =>
  new BackupNotSentError({ reason, ...(cause === undefined ? {} : { cause }) });

const fromLinkError = (cause: PeerLinkError) => {
  switch (cause.reason) {
    case "unknown_link":
    case "expired":
      return notSent("link-ended", cause);
    case "incompatible":
      return notSent("older", cause);
    case "unreachable":
      return notSent("unreachable", cause);
    default:
      return notSent("failed", cause);
  }
};

const fromRefusal = (status: number, body: unknown) => {
  const error = Option.getOrUndefined(decodeRefusal(body))?.error;
  if (error === "linked_environments_off") return notSent("off");
  if (error === "not_a_full_access_link") return notSent("no-full-access");
  if (error === "disk-full") return notSent("disk-full");
  if (status === 401) return notSent("link-ended");
  if (status === 404) return notSent("older");
  return notSent("failed", { status, error });
};

const decodeRefusal = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));
const decodeAnswer = Schema.decodeUnknownEffect(MoorageBackupAnswer);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(MoorageBackupManifest));

/** The service, and `look`: one round of its work, for tests. The rounds run by themselves. */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sets = yield* BackupSets.BackupSets;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const postOverLink = yield* makePostOverLink;
  const isMain = yield* makeIsMainServer;
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const into = path.join(stateDir, "moorage", "backups");
  const receiverFile = path.join(into, "receiver.json");

  let receiver: Receiver | undefined = yield* fs.readFileString(receiverFile).pipe(
    Effect.flatMap(decodeReceiver),
    // Lost or unreadable, it is chosen again, and a computer that has the backup says so.
    Effect.orElseSucceed(() => undefined),
  );
  let saveFailed: { readonly reason: MoorageBackupStatus["problem"]; readonly at: number } | null =
    null;
  /** What came of the last try with each computer that did not take the newest. */
  const refused = new Map<
    EnvironmentId,
    {
      readonly label: string;
      readonly reason: MoorageBackupSendProblem;
      readonly of: string;
      readonly at: number;
    }
  >();

  /**
   * Newest first, and only those of the lists this server has now: it can have had others before. One
   * from a day that has not come is from when this computer's clock was wrong.
   */
  const kept = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const lists = Option.isNone(products)
      ? undefined
      : yield* products.value.mainServerId.pipe(Effect.orElseSucceed(() => undefined));
    return (yield* sets.list(into)).filter(
      ({ manifest }) =>
        manifest.takenAt <= now && (lists === undefined || manifest.mainServer === lists),
    );
  });

  const saveIfDue = Effect.fn("Backups.saveIfDue")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const [newest] = yield* kept;
    if (newest !== undefined && now - newest.manifest.takenAt < DAY_MS) return;
    if (saveFailed !== null && now - saveFailed.at < AGAIN_AFTER_MS) return;
    const { label } = yield* environment.getDescriptor;
    yield* sets.save({ into, from: label }).pipe(
      Effect.andThen(sets.prune(into)),
      Effect.matchEffect({
        onSuccess: () =>
          Effect.sync(() => {
            saveFailed = null;
          }),
        onFailure: (error) =>
          Effect.logWarning("Could not back up Work Items, skills and Products", {
            cause: error,
          }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                saveFailed = {
                  reason: error.reason === "missing" ? "failed" : error.reason,
                  at: now,
                };
              }),
            ),
          ),
      }),
    );
  });

  const readPiece = (file: string, from: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(file);
        yield* handle.seek(BigInt(from), "start");
        return yield* handle.readAlloc(MOORAGE_BACKUP_PIECE_BYTES);
      }),
    ).pipe(Effect.map(Option.getOrElse(() => new Uint8Array())));

  const deliver = Effect.fn("Backups.deliver")(function* (
    { environmentId }: PeerLinkSummary,
    { folder, manifest }: BackupSets.BackupSet,
  ) {
    const peer = yield* links.resolve(environmentId).pipe(Effect.mapError(fromLinkError));
    if (peer.capabilities.moorageBackups !== true) return yield* notSent("older");
    const post = (route: string, body: Uint8Array, type: string) =>
      postOverLink(peer, route, HttpClientRequest.bodyUint8Array(body, type), body.byteLength).pipe(
        Effect.mapError(({ cause }) => notSent("unreachable", cause)),
        Effect.flatMap(({ status, json }) =>
          status === 200
            ? decodeAnswer(json).pipe(Effect.mapError((cause) => notSent("failed", cause)))
            : Effect.fail(fromRefusal(status, json)),
        ),
      );
    const text = yield* encodeManifest(manifest).pipe(
      Effect.mapError((cause) => notSent("failed", cause)),
    );
    let answer = yield* post(
      MOORAGE_BACKUPS_ROUTE,
      new TextEncoder().encode(text),
      "application/json",
    );
    // Each answer is the other computer's own count of what it has, so a lost one costs nothing.
    let last = "";
    while (answer.status === "send") {
      const asked = `${answer.database} ${answer.from}`;
      if (asked === last) return yield* notSent("failed", { asksAgainFor: asked });
      last = asked;
      const { database, from } = answer;
      const piece = yield* readPiece(path.join(folder, `${database}.gz`), from).pipe(
        Effect.mapError((cause) => notSent("failed", cause)),
      );
      answer = yield* post(
        `${MOORAGE_BACKUPS_ROUTE}/${manifest.mainServer}/${manifest.id}/${database}/${from}`,
        piece,
        "application/octet-stream",
      );
    }
    return answer.folder;
  });

  const sendIfDue = Effect.fn("Backups.sendIfDue")(function* () {
    const [newest] = yield* kept;
    if (newest === undefined || receiver?.id === newest.manifest.id) return;
    const { id, takenAt } = newest.manifest;
    const computers = receiversOf(
      links.disabled === undefined ? yield* storedPeerLinks(links) : [],
      receiver?.environmentId,
    );
    for (const environmentId of refused.keys())
      if (!computers.some((computer) => computer.environmentId === environmentId))
        refused.delete(environmentId);
    for (const computer of computers) {
      const { environmentId, label } = computer;
      const now = yield* Clock.currentTimeMillis;
      // A link made again is another try.
      const of = `${id} ${DateTime.formatIso(computer.linkedAt)}`;
      const before = refused.get(environmentId);
      const waits =
        before?.of === of && before.reason !== "unreachable" && now - before.at < AGAIN_AFTER_MS;
      if (waits) continue;
      const sent = yield* deliver(computer, newest).pipe(Effect.result);
      if (sent._tag === "Success") {
        receiver = { environmentId, label, id, takenAt, folder: sent.success };
        refused.clear();
        yield* encodeReceiver(receiver).pipe(
          Effect.flatMap((contents) =>
            writeFileStringAtomically({ filePath: receiverFile, contents }),
          ),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        return;
      }
      const { reason, cause } = sent.failure;
      if (reason === "failed")
        yield* Effect.logWarning("A linked computer did not take the backup", {
          environmentId,
          cause,
        });
      refused.set(environmentId, { label, reason, of, at: now });
      // The one that has the backups is off, and gets this one when it is back. One that stays away
      // may never be, and then the newest would be on no other disk than this server's.
      if (
        environmentId === receiver?.environmentId &&
        reason === "unreachable" &&
        now - receiver.takenAt < MOORAGE_BACKUP_AWAY_MS
      )
        return;
    }
  });

  /** Lists that are kept and not used need no backup, and would take the place of the ones in use. */
  const onMain = <E, R>(work: Effect.Effect<void, E, R>) =>
    Effect.flatMap(isMain, (here) => (here ? work : Effect.void));
  const look = onMain(saveIfDue()).pipe(
    Effect.andThen(onMain(sendIfDue())),
    Effect.catchCause((cause) => Effect.logWarning("Could not look after the backups", { cause })),
    (yield* Semaphore.make(1)).withPermit,
    Effect.withSpan("Backups.look"),
  );
  yield* forkParked(
    Effect.sleep(FIRST_LOOK).pipe(
      Effect.andThen(look.pipe(Effect.andThen(Effect.sleep(ROUND)), Effect.forever)),
    ),
  );

  const elsewhere = Effect.fnUntraced(function* (newest: string | undefined) {
    if (receiver === undefined) {
      const [first] = refused.values();
      return first === undefined
        ? null
        : { label: first.label, newest: null, problem: first.reason };
    }
    const { environmentId, label, id, takenAt, folder } = receiver;
    const link = links.disabled === undefined ? yield* links.get(environmentId) : Option.none();
    const problem =
      id === newest
        ? null
        : Option.isNone(link)
          ? "link-ended"
          : link.value.access !== "full-access"
            ? "no-full-access"
            : (refused.get(environmentId)?.reason ?? null);
    return { label, newest: { takenAt, folder }, problem };
  });

  const status: Backups["Service"]["status"] = Effect.gen(function* () {
    const own = yield* kept;
    const newest = own[0];
    return {
      newest:
        newest === undefined ? null : { takenAt: newest.manifest.takenAt, folder: newest.folder },
      kept: own.length,
      problem: saveFailed?.reason ?? null,
      elsewhere: yield* elsewhere(newest?.manifest.id),
    };
  }).pipe(Effect.withSpan("Backups.status"));

  return { backups: Backups.of({ status }), look };
});

export const layer = Layer.effect(
  Backups,
  Effect.map(make, ({ backups }) => backups),
);
