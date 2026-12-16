import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

const layerServerSettings = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "moorage-code-folder-settings-test-",
        }),
      ),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("code folder validation", (it) => {
  it.effect("accepts an existing writable folder, expands ~/, and allows resetting to empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-code-home-" });
      const codeDir = path.join(tempHome, "code");
      yield* fs.makeDirectory(codeDir);

      const savedAbsolute = yield* settings
        .updateSettings({ addProjectBaseDirectory: codeDir, ghqCloneLayout: true })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, tempHome));
      assert.equal(savedAbsolute.addProjectBaseDirectory, codeDir);
      assert.equal(savedAbsolute.ghqCloneLayout, true);

      const savedHomeRelative = yield* settings
        .updateSettings({ addProjectBaseDirectory: "~/code" })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, tempHome));
      assert.equal(savedHomeRelative.addProjectBaseDirectory, "~/code");

      const cleared = yield* settings
        .updateSettings({ addProjectBaseDirectory: "" })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, tempHome));
      assert.equal(cleared.addProjectBaseDirectory, "");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "refuses a missing folder or regular file with a plain reason and keeps the old value",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const settings = yield* ServerSettingsModule.ServerSettingsService;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-code-validate-" });
        const validDir = path.join(tempDir, "valid");
        const filePath = path.join(tempDir, "not-a-dir.txt");
        const missingDir = path.join(tempDir, "does-not-exist");
        yield* fs.makeDirectory(validDir);
        yield* fs.writeFileString(filePath, "hello");

        yield* settings.updateSettings({ addProjectBaseDirectory: validDir });

        const missingError = yield* Effect.flip(
          settings.updateSettings({ addProjectBaseDirectory: missingDir }),
        );
        assert.equal(missingError.operation, "validate-code-folder");
        assert.include(missingError.message, "Folder does not exist");

        const fileError = yield* Effect.flip(
          settings.updateSettings({ addProjectBaseDirectory: filePath }),
        );
        assert.equal(fileError.operation, "validate-code-folder");
        assert.include(fileError.message, "Path is not a folder");

        const current = yield* settings.getSettings;
        assert.equal(current.addProjectBaseDirectory, validDir);
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses a read-only folder with a plain reason and keeps the old value", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const settings = yield* ServerSettingsModule.ServerSettingsService;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "moorage-code-readonly-" });
      const validDir = path.join(tempDir, "valid");
      const readOnlyDir = path.join(tempDir, "readonly");
      yield* fs.makeDirectory(validDir);
      yield* fs.makeDirectory(readOnlyDir);
      yield* fs.chmod(readOnlyDir, 0o555);

      yield* Effect.addFinalizer(() => fs.chmod(readOnlyDir, 0o755).pipe(Effect.ignore));

      yield* settings.updateSettings({ addProjectBaseDirectory: validDir });

      const error = yield* Effect.flip(
        settings.updateSettings({ addProjectBaseDirectory: readOnlyDir }),
      );
      assert.equal(error.operation, "validate-code-folder");
      assert.include(error.message, "Folder is not writable");

      const current = yield* settings.getSettings;
      assert.equal(current.addProjectBaseDirectory, validDir);
    }).pipe(Effect.provide(layerServerSettings())),
  );
});
