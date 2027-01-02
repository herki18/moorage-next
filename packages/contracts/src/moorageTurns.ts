import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";

export const MOORAGE_TURNS_WS_METHODS = {
  moorageTurnsCounts: "moorage.turns.counts",
  moorageTurnsPage: "moorage.turns.page",
  moorageTurnsStop: "moorage.turns.stop",
  moorageTurnsSetOff: "moorage.turns.setOff",
  moorageTurnsSetLimit: "moorage.turns.setLimit",
} as const;

/** What a project's script calls a sort of heavy command, as the `turn` program takes it. */
const TurnKind = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/));
const TurnPlaces = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999 }));

// As wide as what `turn` itself reads, so that everything written by hand can be kept.
const limitFields = {
  total: Schema.NullOr(NonNegativeInt).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  kinds: Schema.Record(Schema.String, NonNegativeInt).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
};

/** A project's own limits, which count besides those of the computer. */
export const ProjectTurnLimits = Schema.Struct({
  ...limitFields,
  off: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type ProjectTurnLimits = typeof ProjectTurnLimits.Type;

/** How many heavy commands may run at once. Without a total, as many as suit the computer. */
export const TurnLimits = Schema.Struct({
  ...limitFields,
  /**
   * The most memory all of them may use together, in bytes. Null for as much as is free. Absent
   * after an older version, which doesn't know it, saved the settings.
   */
  memory: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** Written by hand for folders that belong to no project of the app. */
  folders: Schema.Array(
    Schema.Struct({ ...ProjectTurnLimits.fields, folders: Schema.Array(Schema.String) }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type TurnLimits = typeof TurnLimits.Type;

/** Why a command waits. A newer `turn` may send a code this version doesn't know. */
export const TurnWhy = Schema.Struct({
  code: Schema.String,
  used: Schema.optionalKey(NonNegativeInt),
  /** Places, or bytes where memory is short. */
  allowed: Schema.optionalKey(NonNegativeInt),
  /** The projects whose commands hold the places. */
  running: Schema.optionalKey(Schema.Array(Schema.String)),
  needs: Schema.optionalKey(NonNegativeInt),
  free: Schema.optionalKey(NonNegativeInt),
});
export type TurnWhy = typeof TurnWhy.Type;

const TurnOrigin = {
  /** Null for a folder that belongs to no project of the app. */
  projectId: Schema.NullOr(ProjectId),
  project: Schema.String,
  program: Schema.String,
  /** Absent for people who may only look, as is the whole command. */
  thread: Schema.optionalKey(Schema.NullOr(ThreadId)),
};

/** Times are Unix seconds, and memory is bytes. */
export const TurnCommand = Schema.Struct({
  ...TurnOrigin,
  id: Schema.String,
  kind: Schema.String,
  command: Schema.optionalKey(Schema.String),
  asked: NonNegativeInt,
  started: Schema.NullOr(NonNegativeInt),
  /** Since when it has done nothing, once it has lent its place to others. */
  idle: Schema.NullOr(NonNegativeInt),
  paused: Schema.Boolean,
  /** Runs within another one, whose place it shares. */
  inside: Schema.Boolean,
  /** The memory it asked for, and the most it may use. */
  asks: Schema.NullOr(NonNegativeInt),
  /** What is reckoned with instead, after what earlier runs used. */
  needs: Schema.NullOr(NonNegativeInt),
  /** Uses so little that it doesn't count in the total. */
  isSmall: Schema.Boolean,
  used: Schema.NullOr(NonNegativeInt),
  /**
   * What it uses is part of what all agents use. Absent from an older server, where that is so for
   * those that asked for no memory.
   */
  amongAgents: Schema.optionalKey(Schema.Boolean),
  why: Schema.NullOr(TurnWhy),
});
export type TurnCommand = typeof TurnCommand.Type;

/** A large command an agent started without taking a turn. */
export const LooseCommand = Schema.Struct({
  ...TurnOrigin,
  pid: NonNegativeInt,
  command: Schema.optionalKey(Schema.String),
  started: NonNegativeInt,
  used: NonNegativeInt,
});
export type LooseCommand = typeof LooseCommand.Type;

export const EndedTurn = Schema.Struct({
  ...TurnOrigin,
  id: Schema.String,
  kind: Schema.String,
  ended: NonNegativeInt,
  waited: NonNegativeInt,
  took: NonNegativeInt,
  asks: Schema.NullOr(NonNegativeInt),
  peak: Schema.NullOr(NonNegativeInt),
  /** In milliseconds. */
  processor: Schema.NullOr(NonNegativeInt),
  outOfMemory: Schema.Boolean,
  code: Schema.Int,
  /** A word clients translate, or show as it is when they don't know it. */
  how: Schema.String,
  /** What it waited for last. Absent from an older server, null without a wait. */
  why: Schema.optionalKey(Schema.NullOr(TurnWhy)),
});
export type EndedTurn = typeof EndedTurn.Type;

/** Programs of an agent's commands that the system ended because memory ran out. */
export const AgentMemoryEnd = Schema.Struct({
  ended: NonNegativeInt,
  agent: Schema.String,
  /** Null for a program several threads share. Absent for people who may only look. */
  thread: Schema.optionalKey(Schema.NullOr(ThreadId)),
  count: NonNegativeInt,
  /** Whose memory was full. */
  reached: Schema.Literals(["agent", "all-agents", "computer"]),
  limit: Schema.NullOr(NonNegativeInt),
  /** What the system calls the program, where it tells. */
  program: Schema.optionalKey(Schema.String),
  /** The agent itself was ended, not just a command of it. */
  agentEnded: Schema.optionalKey(Schema.Boolean),
});
export type AgentMemoryEnd = typeof AgentMemoryEnd.Type;

export const TurnProject = Schema.Struct({
  /** One of the projects that share a repository. Null for a folder that belongs to none. */
  id: Schema.NullOr(ProjectId),
  name: Schema.String,
  /** Projects of the app that are submodules of this one, and share everything here with it. */
  submodules: Schema.Array(Schema.String),
  off: Schema.Boolean,
  total: Schema.NullOr(NonNegativeInt),
  kinds: Schema.Record(Schema.String, NonNegativeInt),
});
export type TurnProject = typeof TurnProject.Type;

export const TurnsStatus = Schema.Literals(["ok", "not-installed"]);
export type TurnsStatus = typeof TurnsStatus.Type;

export const TurnsPage = Schema.Struct({
  status: TurnsStatus,
  off: Schema.Boolean,
  total: NonNegativeInt,
  /** Nobody set the total: it follows the computer. */
  isTotalAutomatic: Schema.Boolean,
  kinds: Schema.Record(Schema.String, NonNegativeInt),
  /** The most memory for all of them together. Absent from a server that can't limit it. */
  memoryLimit: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  projects: Schema.Array(TurnProject),
  /**
   * Why this server may not change the limits: another one on the computer keeps them, it is a dev
   * version, or the file says something this page can't: it can't be read, is of a newer version,
   * has one limit for several projects, or different ones for clones of a project.
   */
  limitsKeptBy: Schema.NullOr(
    Schema.Literals([
      "other-server",
      "installed-server",
      "damaged",
      "newer",
      "shared-limit",
      "clones-differ",
    ]),
  ),
  memory: Schema.Struct({ total: NonNegativeInt, available: NonNegativeInt }),
  /** In line order. */
  commands: Schema.Array(TurnCommand),
  loose: Schema.Array(LooseCommand),
  /** Newest first, as are the ones below. */
  ended: Schema.Array(EndedTurn),
  memoryEnds: Schema.Array(AgentMemoryEnd),
  agents: Schema.Struct({
    /** What the automatic setting for workers comes to here. */
    automaticWorkers: NonNegativeInt,
    /** Null where the system can't hold agents to a limit. */
    memory: Schema.NullOr(Schema.Struct({ one: NonNegativeInt, all: NonNegativeInt })),
  }),
});
export type TurnsPage = typeof TurnsPage.Type;

export const TurnsPageInput = Schema.Struct({
  /**
   * This app knows the changes of a list below. An older one gets the whole list each time
   * something in it changes, and only the newest that ended.
   */
  takesChanges: Schema.optionalKey(Schema.Boolean),
});
export type TurnsPageInput = typeof TurnsPageInput.Type;

/** The first one is complete; later ones hold only the parts that changed. */
export const TurnsPageUpdate = TurnsPage.mapFields(Struct.map(Schema.optionalKey)).mapFields(
  Struct.assign({
    /** New ones, and others whole in place of the ones with the same ID. `order` has all IDs. */
    commandChanges: Schema.optionalKey(
      Schema.Struct({ changed: Schema.Array(TurnCommand), order: Schema.Array(Schema.String) }),
    ),
    endedChanges: Schema.optionalKey(
      Schema.Struct({ added: Schema.Array(EndedTurn), gone: Schema.Array(Schema.String) }),
    ),
  }),
);
export type TurnsPageUpdate = typeof TurnsPageUpdate.Type;

export const TurnsCounts = Schema.Struct({
  status: TurnsStatus,
  off: Schema.Boolean,
  running: NonNegativeInt,
  waiting: NonNegativeInt,
});
export type TurnsCounts = typeof TurnsCounts.Type;

export const TurnsStopInput = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^\d{1,40}-\d{1,10}$/)),
});
export type TurnsStopInput = typeof TurnsStopInput.Type;

export const TurnsSetOffInput = Schema.Struct({
  /** Null for the whole computer. */
  project: Schema.NullOr(ProjectId),
  off: Schema.Boolean,
});
export type TurnsSetOffInput = typeof TurnsSetOffInput.Type;

export const TurnsSetLimitInput = Schema.Struct({
  project: Schema.NullOr(ProjectId),
  /** Null for all kinds together. */
  kind: Schema.NullOr(TurnKind),
  /** Null for no limit of its own. */
  count: Schema.NullOr(TurnPlaces),
});
export type TurnsSetLimitInput = typeof TurnsSetLimitInput.Type;

export class TurnsControlError extends Schema.TaggedError<TurnsControlError>()(
  "TurnsControlError",
  {
    reason: Schema.Literals([
      "not-installed",
      "not-in-line",
      "still-running",
      "kept-elsewhere",
      "left-alone",
      "unknown-project",
      "failed",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-installed":
        return "turn is not available on this computer.";
      case "not-in-line":
        return "That command is no longer in line.";
      case "still-running":
        return "That command was asked to end, but still runs.";
      case "left-alone":
        return "The file with the limits says something these settings can't, so it was left alone.";
      case "kept-elsewhere":
        return "Another server on this computer keeps these limits.";
      case "unknown-project":
        return "This server doesn't know that project.";
      case "failed":
        return "Could not change that on this computer.";
    }
  }
}

const changeError = Schema.Union([TurnsControlError, EnvironmentAuthorizationError]);

export const MoorageTurnsRpcs = [
  Rpc.make(MOORAGE_TURNS_WS_METHODS.moorageTurnsCounts, {
    payload: Schema.Struct({}),
    success: TurnsCounts,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(MOORAGE_TURNS_WS_METHODS.moorageTurnsPage, {
    payload: TurnsPageInput,
    success: TurnsPageUpdate,
    error: EnvironmentAuthorizationError,
    stream: true,
  }),
  Rpc.make(MOORAGE_TURNS_WS_METHODS.moorageTurnsStop, {
    payload: TurnsStopInput,
    error: changeError,
  }),
  Rpc.make(MOORAGE_TURNS_WS_METHODS.moorageTurnsSetOff, {
    payload: TurnsSetOffInput,
    error: changeError,
  }),
  Rpc.make(MOORAGE_TURNS_WS_METHODS.moorageTurnsSetLimit, {
    payload: TurnsSetLimitInput,
    error: changeError,
  }),
] as const;
