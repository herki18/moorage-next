import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

const PROC_MEMINFO_PATH = "/proc/meminfo";
const MEM_AVAILABLE_LINE = /^MemAvailable:\s+(\d+)(?:\s*(kB|B))?$/m;
const MEM_TOTAL_LINE = /^MemTotal:\s+(\d+)(?:\s*(kB|B))?$/m;

const parseMemLineBytes = (text: string, pattern: RegExp): number | undefined => {
  const match = pattern.exec(text);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  if (!Number.isSafeInteger(amount) || amount < 0) return undefined;
  const unit = match[2] ?? "kB";
  const bytes = unit === "B" ? amount : amount * 1024;
  return Number.isSafeInteger(bytes) ? bytes : undefined;
};

export interface SystemMemoryReading {
  readonly availableBytes: number | undefined;
  readonly totalBytes: number | undefined;
}

export class SystemMemory extends Context.Service<
  SystemMemory,
  {
    readonly availableBytes: Effect.Effect<number | undefined>;
    readonly read: Effect.Effect<SystemMemoryReading>;
  }
>()("@t3tools/build-service/SystemMemory") {}

const makeProc = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const read: SystemMemory["Service"]["read"] = fs.readFileString(PROC_MEMINFO_PATH).pipe(
    Effect.map((text): SystemMemoryReading => ({
      availableBytes: parseMemLineBytes(text, MEM_AVAILABLE_LINE),
      totalBytes: parseMemLineBytes(text, MEM_TOTAL_LINE),
    })),
    Effect.orElseSucceed((): SystemMemoryReading => ({
      availableBytes: undefined,
      totalBytes: undefined,
    })),
    Effect.withSpan("SystemMemory.read"),
  );

  const availableBytes: SystemMemory["Service"]["availableBytes"] = read.pipe(
    Effect.map((reading) => reading.availableBytes),
  );

  return SystemMemory.of({ availableBytes, read });
});

export const layerProc = Layer.effect(SystemMemory, makeProc);

export const makeFakeSystemMemory = (
  initialBytes: number | undefined,
  initialTotalBytes?: number | undefined,
) => {
  let available = initialBytes;
  let total = initialTotalBytes;

  const service = SystemMemory.of({
    availableBytes: Effect.sync(() => available),
    read: Effect.sync(() => ({ availableBytes: available, totalBytes: total })),
  });

  return {
    service,
    layer: Layer.succeed(SystemMemory, service),
    setAvailableBytes: (bytes: number | undefined) => {
      available = bytes;
    },
    setTotalBytes: (bytes: number | undefined) => {
      total = bytes;
    },
  };
};
