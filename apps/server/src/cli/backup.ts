import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";

import * as BootService from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import * as BackupSets from "../moorage/backups/BackupSets.ts";
import { keepsProducts } from "../moorage/products/home.ts";
import { expandHomePath } from "../os-jank.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";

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
        const { manifest, replaced } = yield* service.withStopped(
          ServerOwnership.holdServerOwnershipLock(config.serverRuntimeStatePath).pipe(
            Effect.andThen(sets.restore(folder, { replace: flags.replace })),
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
        if (!(yield* keepsProducts))
          yield* Console.log("This server is not the main server, so it does not use them yet.");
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
