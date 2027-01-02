import {
  type MoorageWorkItem,
  MoorageWorkNumber,
  MoorageWorkUnavailableError,
} from "@t3tools/contracts/moorageWork";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { served } from "../../mainServer/Served.ts";
import * as ProductStore from "../../products/ProductStore.ts";
import * as WorkStore from "../WorkStore.ts";
import { type WorkItemRef, WorkToolkit } from "./tools.ts";

const refOf = (item: MoorageWorkItem): WorkItemRef => ({
  number: item.number,
  kind: item.kind,
  title: item.title,
  state: item.state,
  revision: item.revision,
});

const CHANGED_PARTS = [
  ["parent", "the parent"],
  ["title", "the title"],
  ["area", "the area"],
  ["priority", "the priority"],
  ["size", "the size"],
  ["impact", "the impact"],
  ["origin", "the origin"],
  ["problem", "the problem"],
  ["scope", "the scope"],
  ["approach", "the approach"],
  ["requirements", "the requirements"],
  ["acceptance", "the acceptance lines"],
] as const;

/** An agent's change leaves a note, so the history says which agent changed what. */
const changeNote = (input: Partial<Record<(typeof CHANGED_PARTS)[number][0], unknown>>) => {
  const parts = CHANGED_PARTS.flatMap(([key, words]) => (input[key] === undefined ? [] : [words]));
  if (parts.length === 0) return undefined;
  const listed =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `Changed ${listed}.`;
};

const requirementLines = (
  requirements:
    | ReadonlyArray<{
        readonly id?: number | undefined;
        readonly text: string;
        readonly deferred?: boolean | undefined;
      }>
    | undefined,
) =>
  requirements?.map(({ id, text, deferred }) => ({
    ...(id === undefined ? {} : { id }),
    text,
    deferred: deferred ?? false,
  }));

const acceptanceLines = (
  acceptance:
    | ReadonlyArray<{
        readonly id?: number | undefined;
        readonly text: string;
        readonly covers?: ReadonlyArray<number> | undefined;
      }>
    | undefined,
) =>
  acceptance?.map(({ id, text, covers }) => ({
    ...(id === undefined ? {} : { id }),
    text,
    covers: covers ?? [],
  }));

const { tools } = WorkToolkit;
/** What a helper's words were passed on by, which its own server found out. */
const PassedOn = { note: Schema.optional(Schema.String) };

/** The Work tools as the main server answers them. */
export const workServed = Effect.gen(function* () {
  const store = yield* Effect.serviceOption(WorkStore.WorkStore);
  const products = yield* Effect.serviceOption(ProductStore.ProductStore);

  const work = Effect.gen(function* () {
    if (Option.isNone(store)) return yield* new MoorageWorkUnavailableError({ operation: "open" });
    return store.value;
  });

  return {
    list: served({
      name: "work_list",
      input: tools.work_list.parametersSchema,
      success: tools.work_list.successSchema,
      failure: tools.work_list.failureSchema,
      writes: false,
      run: Effect.fnUntraced(function* (input) {
        const service = yield* work;
        const listed = yield* service.list;
        const final = new Set(
          listed.kinds.flatMap((kind) =>
            kind.states.filter((state) => state.final).map((state) => `${kind.key}:${state.key}`),
          ),
        );
        const query = input.query?.toLowerCase().replace(/^#/, "");
        const matched = listed.items
          .filter(
            (item) =>
              (input.project === undefined || item.project === input.project) &&
              (input.kind === undefined || item.kind === input.kind) &&
              (input.state === undefined || item.state === input.state) &&
              (input.finished === true ||
                (!item.archived && !final.has(`${item.kind}:${item.state}`))) &&
              (query === undefined ||
                String(item.number) === query ||
                item.title.toLowerCase().includes(query)),
          )
          .reverse();
        const limit = input.limit ?? 50;
        const projectList = Option.isNone(products)
          ? []
          : (yield* products.value.list.pipe(
              Effect.orElseSucceed(() => ({ products: [], revision: 0 })),
            )).products.flatMap((product) =>
              product.projects.map((project) => ({
                slug: project.slug,
                name: project.name,
                product: product.slug,
                repository: project.repository,
                areas: product.areas,
              })),
            );
        return {
          items: matched.slice(0, limit).map((item) => ({
            number: item.number,
            kind: item.kind,
            title: item.title,
            state: item.state,
            project: item.project,
            parent: item.parent,
            area: item.area,
          })),
          more: matched.length > limit,
          milestones: listed.milestones
            .filter(
              (milestone) =>
                (input.project === undefined || milestone.project === input.project) &&
                (input.finished === true || milestone.status !== "closed"),
            )
            .map((milestone) => ({
              number: milestone.number,
              project: milestone.project,
              title: milestone.title,
              status: milestone.status,
              members: milestone.members,
            })),
          projects: projectList.filter(
            (project) => input.project === undefined || project.slug === input.project,
          ),
        };
      }),
    }),
    read: served({
      name: "work_read",
      input: tools.work_read.parametersSchema,
      success: tools.work_read.successSchema,
      failure: tools.work_read.failureSchema,
      writes: false,
      run: Effect.fnUntraced(function* (input) {
        const service = yield* work;
        const listed = yield* service.list;
        const milestone = listed.milestones.find(({ number }) => number === input.number);
        if (milestone !== undefined) return { milestone, threads: [] };
        const read = yield* service.get(input.number);
        return {
          item: read.item,
          tasks: read.tasks,
          threads: (listed.threads ?? [])
            .filter((tie) => tie.number === input.number)
            .map(({ environmentId, threadId, how }) => ({ environmentId, threadId, how })),
        };
      }),
    }),
    file: served({
      name: "work_file",
      input: tools.work_file.parametersSchema,
      success: tools.work_file.successSchema,
      failure: tools.work_file.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        const { requirements, acceptance, ...rest } = input;
        const requirementList = requirementLines(requirements);
        const acceptanceList = acceptanceLines(acceptance);
        const item = yield* service.create(
          {
            ...rest,
            ...(requirementList === undefined ? {} : { requirements: requirementList }),
            ...(acceptanceList === undefined ? {} : { acceptance: acceptanceList }),
          },
          from,
        );
        yield* service.tie({ number: item.number, ...from.thread, how: "filed" }, from);
        return refOf(item);
      }),
    }),
    update: served({
      name: "work_update",
      input: tools.work_update.parametersSchema,
      success: tools.work_update.successSchema,
      failure: tools.work_update.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        const { requirements, acceptance, ...rest } = input;
        const requirementList = requirementLines(requirements);
        const acceptanceList = acceptanceLines(acceptance);
        const item = yield* service.update(
          {
            ...rest,
            ...(requirementList === undefined ? {} : { requirements: requirementList }),
            ...(acceptanceList === undefined ? {} : { acceptance: acceptanceList }),
          },
          from,
        );
        const note = changeNote(input);
        if (note !== undefined) yield* service.addNote({ number: item.number, text: note }, from);
        return refOf(item);
      }),
    }),
    decide: served({
      name: "work_decide",
      input: Schema.Struct({ ...tools.work_decide.parametersSchema.fields, ...PassedOn }),
      success: tools.work_decide.successSchema,
      failure: tools.work_decide.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        return refOf(yield* service.decide(input, from));
      }),
    }),
    markDone: served({
      name: "work_mark_done",
      input: Schema.Struct({ ...tools.work_mark_done.parametersSchema.fields, ...PassedOn }),
      success: tools.work_mark_done.successSchema,
      failure: tools.work_mark_done.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        return refOf(yield* service.markDone(input, from));
      }),
    }),
    sendBack: served({
      name: "work_send_back",
      input: Schema.Struct({ ...tools.work_send_back.parametersSchema.fields, ...PassedOn }),
      success: tools.work_send_back.successSchema,
      failure: tools.work_send_back.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        return refOf(yield* service.sendBack(input, from));
      }),
    }),
    note: served({
      name: "work_note",
      input: tools.work_note.parametersSchema,
      success: tools.work_note.successSchema,
      failure: tools.work_note.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        const note = yield* service.addNote(input, from);
        return { number: input.number, sequence: note.sequence };
      }),
    }),
    recordLanding: served({
      name: "work_record_landing",
      input: tools.work_record_landing.parametersSchema,
      success: tools.work_record_landing.successSchema,
      failure: tools.work_record_landing.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        return refOf(yield* service.recordLanding(input, from));
      }),
    }),
    linkPullRequest: served({
      name: "work_link_pull_request",
      input: tools.work_link_pull_request.parametersSchema,
      success: tools.work_link_pull_request.successSchema,
      failure: tools.work_link_pull_request.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        return refOf(yield* service.linkPullRequest(input, from));
      }),
    }),
    attach: served({
      name: "work_attach",
      input: Schema.Struct({ number: MoorageWorkNumber }),
      success: tools.work_attach.successSchema,
      failure: tools.work_attach.failureSchema,
      writes: true,
      run: Effect.fnUntraced(function* (input, from) {
        const service = yield* work;
        const tie = yield* service.tie(
          { number: input.number, ...from.thread, how: "worked_on" },
          from,
        );
        const { state } = (yield* service.get(tie.number)).item;
        return { number: tie.number, how: tie.how, state };
      }),
    }),
  };
});
