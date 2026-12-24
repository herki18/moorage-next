import type { AgentMemorySetting } from "@t3tools/contracts/moorageMemory";

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

export interface AgentMemoryLimits {
  readonly one: { readonly max: number; readonly swapMax: number };
  readonly all: { readonly max: number; readonly swapMax: number };
}

const wholeMiB = (bytes: number) => Math.floor(bytes / MiB) * MiB;
const between = (value: number, least: number, most: number) =>
  Math.max(least, Math.min(value, most));

export const DEFAULT_AGENT_MEMORY: AgentMemorySetting = {
  oneAgentBytes: null,
  allAgentsBytes: null,
};

/**
 * Hard limits only: a soft limit (MemoryHigh) stalls a runaway for hours instead of ending it.
 * All agents of one server get 60% of the memory, which leaves room for the server and a desktop;
 * one agent gets 45% of that. The 6 GB floors keep small computers usable, where a single agent
 * with a test run already needs most of it.
 */
function defaults(totalBytes: number, platform: NodeJS.Platform) {
  // Windows counts what programs reserve, which is far more than they use.
  const [ofAll, ofOne] = platform === "win32" ? [0.7, 0.5] : [0.6, 0.45];
  const all = Math.max(totalBytes * ofAll, Math.min(6 * GiB, totalBytes * 0.75));
  const one = Math.max(all * ofOne, Math.min(6 * GiB, all * 0.85));
  return { one: wholeMiB(one), all: wholeMiB(all) };
}

/**
 * Windows only, where nothing else ends a program when memory runs out. Limits can't do that alone:
 * what other programs leave free changes by more than what a type check needs.
 */
export const memoryToKeepFree = (totalBytes: number) =>
  wholeMiB(Math.min(4 * GiB, totalBytes / 16));

/** What the owner can choose from: an agent must be able to start, and the computer to go on. */
export function agentMemoryRange(totalBytes: number, platform: NodeJS.Platform = "linux") {
  const usual = defaults(totalBytes, platform);
  const most = Math.max(usual.all, wholeMiB(totalBytes - Math.max(GiB, totalBytes / 10)));
  const least = (usualBytes: number) => Math.min(usualBytes, 2 * GiB);
  return {
    one: { default: usual.one, least: least(usual.one), most },
    all: { default: usual.all, least: least(usual.all), most },
  };
}

/** The limits that count now, from the setting or the default, on every system that has them. */
export function agentMemoryLimits(
  totalBytes: number,
  setting: AgentMemorySetting = DEFAULT_AGENT_MEMORY,
  platform: NodeJS.Platform = "linux",
): AgentMemoryLimits {
  const { one, all } = agentMemoryRange(totalBytes, platform);
  // One from another computer, or from before this one lost memory, may not fit here.
  const allMax = wholeMiB(between(setting.allAgentsBytes ?? all.default, all.least, all.most));
  const oneMax = wholeMiB(between(setting.oneAgentBytes ?? one.default, one.least, allMax));
  const swapAll = Math.min(4 * GiB, totalBytes / 16);
  return {
    one: { max: oneMax, swapMax: wholeMiB(Math.min(GiB, swapAll)) },
    all: { max: allMax, swapMax: wholeMiB(swapAll) },
  };
}

export const memoryLimitProperties = ({ max, swapMax }: AgentMemoryLimits["one"]) => [
  `MemoryMax=${max}`,
  `MemorySwapMax=${swapMax}`,
];
