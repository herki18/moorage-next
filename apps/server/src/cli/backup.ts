import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";

import * as BootService from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import * as BackupSets from "../moorage/backups/BackupSets.ts";
import { restoreHere } from "../moorage/backups/restoreHere.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";

/** The lists are back, and the person must not take that for all of it. */
class MainServerNotSavedError extends Schema.TaggedError<MainServerNotSavedError>()(
  "MainServerNotSavedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `The backup was put back, but this server could not save that it is the main server now: ${this.reason}. Your other computers may not use these lists. Once that is solved, run this again with --replace.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const restoreCommand = Command.make("restore", {
  ...projectLocationFlags,
  folder: Argument.String("folder").pipe(
    Argument.withDescription("The folder of one backup, with its manifest.json."),
  ),
  replace: Flag.Boolean("replace").pipe(
    Flag.withDescription(
      "Replace the Work Items, skills and Products this server has. They are kept in a folder.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Check a backup and put its Work Items, skills, Products and instructions on this server. Pauses and restarts the background service as needed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      const path = yield* Path.Path;
      const folder = path.resolve(yield* expandHomePath(flags.folder));
      yield* Effect.gen(function* () {
        const sets = yield* BackupSets.BackupSets;
        // A bad one is refused before anything is stopped.
        yield* sets.check(folder);
        const service = yield* BootService.BootService;
        const { manifest, replaced, choice } = yield* service.withStopped(
          ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
            Effect.andThen(restoreHere(folder, { replace: flags.replace })),
            Effect.catchIf(
              (error) => error._tag === "BackupNotRestoredError" && error.reason === "has-data",
              (error) =>
                Console.error(
                  "To replace them, run this again with --replace. They are then kept in a folder of their own.",
                ).pipe(Effect.andThen(Effect.fail(error))),
            ),
            Effect.scoped,
          ),
        );
        const made = DateTime.formatIso(DateTime.makeUnsafe(manifest.takenAt));
        yield* Console.log(
          `Work Items, skills, Products and instructions are back as they were on ${manifest.from} at ${made}.`,
        );
        if (replaced !== null) yield* Console.log(`What this server had before is in ${replaced}`);
        yield* Console.log(
          "Artifacts, chat history and the keys of MCP servers are not part of a backup.",
        );
        switch (choice.outcome) {
          case "here":
            return yield* Console.log(
              [
                "This server is the main server now. Link your other computers with it, in both directions and with full access.",
                `If the old main server, ${manifest.from}, still runs or comes back, link this server to it with full access too. It then gives up the job by itself. Until then it goes on with its own lists.`,
              ].join("\n"),
            );
          case "kept":
            return yield* Console.log(
              `This server uses the lists on ${choice.main}, and that did not change. The ones from the backup are kept here and not used. To use them on all your computers, open Settings > Environments in the app and choose the lists on this server under "Lists not in use".`,
            );
          case "not-saved":
            return yield* new MainServerNotSavedError({ reason: choice.reason });
        }
      }).pipe(
        Effect.provide(
          Layer.merge(BackupSets.layer, CliService.layer(config)).pipe(
            Layer.provideMerge(ServerConfig.layer(config)),
          ),
        ),
      );
    }),
  ),
);

export const backupCommand = Command.make("backup").pipe(
  Command.withDescription("Put a backup of Work Items, skills and Products back on this server."),
  Command.withSubcommands([restoreCommand]),
);
