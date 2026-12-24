const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export interface AgentMemoryLimits {
  readonly one: { readonly max: number; readonly swapMax: number };
  readonly all: { readonly max: number; readonly swapMax: number };
}

const wholeMiB = (bytes: number) => Math.floor(bytes / MiB) * MiB;

/**
 * Hard limits only: a soft limit (MemoryHigh) stalls a runaway for hours instead of ending it.
 * All agents of one server get 60% of the memory, which leaves room for the server and a desktop;
 * one agent gets 45% of that. The 6 GB floors keep small computers usable, where a single agent
 * with a test run already needs most of it.
 */
export function agentMemoryLimits(totalBytes: number): AgentMemoryLimits {
  const all = Math.max(totalBytes * 0.6, Math.min(6 * GiB, totalBytes * 0.75));
  const one = Math.max(all * 0.45, Math.min(6 * GiB, all * 0.85));
  const swapAll = Math.min(4 * GiB, totalBytes / 16);
  return {
    one: { max: wholeMiB(one), swapMax: wholeMiB(Math.min(GiB, swapAll)) },
    all: { max: wholeMiB(all), swapMax: wholeMiB(swapAll) },
  };
}

export const memoryLimitProperties = ({ max, swapMax }: AgentMemoryLimits["one"]) => [
  `MemoryMax=${max}`,
  `MemorySwapMax=${swapMax}`,
];
