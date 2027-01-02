import type { MoorageBackupManifest } from "@t3tools/contracts/moorageBackups";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as MainServerChoice from "../mainServer/MainServerChoice.ts";
import * as BackupSets from "./BackupSets.ts";

/**
 * What the saved choice became: `here`, `kept` with the other main server this one goes on asking,
 * or `not-saved`.
 */
export type ChoiceAfterRestore =
  | { readonly outcome: "here" }
  | { readonly outcome: "kept"; readonly main: string }
  | { readonly outcome: "not-saved"; readonly reason: string };

/** With what SQLite or the disk said, which lies under the errors that say what failed. */
const notSaved = (error: unknown) => {
  let cause = error;
  while (Predicate.isObject(cause) && Predicate.isObject(cause.cause)) cause = cause.cause;
  return {
    outcome: "not-saved",
    reason: cause instanceof Error ? cause.message : String(cause),
  } as const;
};

/** The backup's lists are here now, so this server has their job, unless it asks another one. */
const chooseAfter = Effect.fn("restoreHere.choose")(function* ({
  mainServer,
  takenAt,
}: MoorageBackupManifest): Effect.fn.Return<
  ChoiceAfterRestore,
  never,
  MainServerChoice.MainServerChoice
> {
  const choice = yield* MainServerChoice.MainServerChoice;
  const { main } = yield* choice.current;
  // Only a person may take the job from it, and here they only asked for a backup.
  if (main !== null) return { outcome: "kept", main: main.label };
  return yield* choice.take({ id: mainServer, after: takenAt }).pipe(
    Effect.as({ outcome: "here" } as const),
    Effect.catch((error) => Effect.succeed(notSaved(error))),
  );
});

/**
 * Restores a backup on a server that is stopped, by a person's command, and makes it the main one.
 * The choice is opened only here, as `BackupSets.restore` is also used where another one is made.
 */
export const restoreHere = Effect.fn("restoreHere")(function* (
  folder: string,
  options: { readonly replace: boolean },
) {
  const sets = yield* BackupSets.BackupSets;
  const restored = yield* sets.restore(folder, options);
  const choice = yield* chooseAfter(restored.manifest).pipe(
    Effect.provide(MainServerChoice.layer.pipe(Layer.provide(ServerEnvironment.layerIdentity)), {
      local: true,
    }),
    // Such as an environment id that can't be read. The lists are in place all the same.
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not open which server is the main one", { cause }).pipe(
        Effect.as(notSaved(Cause.squash(cause))),
      ),
    ),
  );
  return { ...restored, choice };
});
