import {
  type MoorageResolvedSkill,
  MoorageSkillUnavailableError,
} from "@t3tools/contracts/moorageSkills";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { copyDigest } from "../copies/copyDigest.ts";
import type { CopySource } from "../copies/CopySender.ts";
import * as ReceivedCopies from "../copies/ReceivedCopies.ts";
import { MainServerChoice, makeIsMainServer } from "../mainServer/MainServerChoice.ts";
import * as ProductStore from "../products/ProductStore.ts";
import { repositoryKey } from "../products/repository.ts";
import { computeResolvedSetDigest } from "./bundleValidation.ts";
import {
  binariesOf,
  decodeSkillFiles,
  decodeSkillsCopy,
  encodeSkillFiles,
  encodeSkillsCopy,
  SKILLS_COPY,
  type SkillsCopy,
} from "./skillCopyFormat.ts";
import * as SkillSource from "./SkillSource.ts";
import * as SkillStore from "./SkillStore.ts";

type SkillVersion = Pick<MoorageResolvedSkill, "name" | "effectiveRev" | "digest">;

const identityOf = (skill: MoorageResolvedSkill) =>
  JSON.stringify([
    skill.name,
    skill.effectiveRev,
    skill.headRev,
    skill.mode,
    skill.scope,
    skill.sourceTarget,
  ]);

/** What the server that keeps Products sends. None where the skills' storage did not open. */
export const skillCopySource = Effect.gen(function* () {
  const foundSkills = yield* Effect.serviceOption(SkillSource.SkillSource);
  const foundProducts = yield* Effect.serviceOption(ProductStore.ProductStore);
  if (Option.isNone(foundSkills) || Option.isNone(foundProducts)) return [];
  const source = foundSkills.value;
  const products = foundProducts.value;

  type Named = Pick<SkillsCopy["skills"][number], "blob" | "binaries">;
  /** By the skill's own digest. A version never changes, so its files are read once to name them. */
  const namedOf = new Map<string, Named>();
  const versionOf = new Map<string, SkillVersion>();
  const nameBlobs = Effect.fnUntraced(function* (skill: SkillVersion) {
    const known = namedOf.get(skill.digest);
    if (known !== undefined) return known;
    const files = yield* source.files(skill);
    const blob = copyDigest(yield* encodeSkillFiles(files));
    const binaries = binariesOf(files);
    const named: Named = binaries.length === 0 ? { blob } : { blob, binaries };
    namedOf.set(skill.digest, named);
    versionOf.set(blob, skill);
    return named;
  });

  return [
    {
      kind: SKILLS_COPY,
      changes: source.changes,
      body: Effect.gen(function* () {
        const { products: all } = yield* products.list;
        const keys = all
          .flatMap((product) => product.projects)
          .flatMap((project) => repositoryKey(project.repository) ?? [])
          .toSorted();
        const skills: Array<SkillsCopy["skills"][number]> = [];
        const places = new Map<string, number>();
        const repositories: Record<string, SkillsCopy["repositories"][string]> = {};
        for (const key of keys) {
          const set = yield* source.forRepository(key);
          // Removed since the list was read, which `changes` tells too.
          if (set === null) continue;
          const at: Array<number> = [];
          for (const skill of set.skills) {
            const identity = identityOf(skill);
            let place = places.get(identity);
            if (place === undefined) {
              place = skills.push({ ...skill, ...(yield* nameBlobs(skill)) }) - 1;
              places.set(identity, place);
            }
            at.push(place);
          }
          repositories[key] = { project: set.project, product: set.product, skills: at };
        }
        return {
          body: yield* encodeSkillsCopy({ skills, repositories }),
          blobs: [...new Set(skills.flatMap(({ blob, binaries = [] }) => [blob, ...binaries]))],
        };
      }).pipe(Effect.withSpan("skillCopySource.body")),
      blob: Effect.fn("skillCopySource.blob")(function* (digest: string) {
        const version = versionOf.get(digest);
        if (version === undefined) return yield* source.fileContent(digest);
        return yield* source
          .files(version)
          .pipe(
            Effect.flatMap(encodeSkillFiles),
            Effect.catchTags({ MoorageSkillNotFoundError: () => Effect.succeed(null) }),
          );
      }),
    } satisfies CopySource,
  ];
});

const makeCopied = (copies: ReceivedCopies.ReceivedCopies["Service"]) => {
  let last: { readonly digest: string; readonly content: SkillsCopy } | undefined;

  const unreadable = (cause: unknown) =>
    Effect.logWarning("Could not read the copy of the skills.", { cause }).pipe(
      Effect.andThen(Effect.fail(new MoorageSkillUnavailableError({ operation: "query" }))),
    );

  const current = Effect.fnUntraced(function* () {
    const copy = yield* copies.read(SKILLS_COPY);
    if (copy === null) return null;
    if (last?.digest !== copy.digest)
      last = { digest: copy.digest, content: yield* decodeSkillsCopy(copy.body) };
    return { copy, content: last.content };
  });

  return SkillSource.SkillSource.of({
    forRepository: Effect.fn("SkillSource.forRepository")(function* (key) {
      const found = yield* current();
      const given = found?.content.repositories[key];
      if (found === null || given === undefined) return null;
      const skills = given.skills.map((place) => {
        const { blob: _, binaries: __, ...skill } = found.content.skills[place]!;
        return skill;
      });
      return {
        project: given.project,
        product: given.product,
        setDigest: computeResolvedSetDigest(skills),
        skills,
        brokenPins: [],
      };
    }, Effect.catch(unreadable)),
    files: Effect.fn("SkillSource.files")(
      function* ({ digest }) {
        const found = yield* current();
        const blob = found?.content.skills.find((skill) => skill.digest === digest)?.blob;
        if (found === null || blob === undefined)
          return yield* new ReceivedCopies.CopyReplacedError({ kind: SKILLS_COPY });
        return yield* found.copy.blob(blob).pipe(Effect.flatMap(decodeSkillFiles));
      },
      // The newest copy can still have this version.
      Effect.retry({ times: 2, while: (error) => error._tag === "CopyReplacedError" }),
      // Not "no such skill": a thread would then go on without it, on the strength of half a set.
      Effect.catch(unreadable),
    ),
    fileContent: Effect.fn("SkillSource.fileContent")(
      function* (digest) {
        const copy = yield* copies.read(SKILLS_COPY);
        if (copy === null)
          return yield* new ReceivedCopies.CopyReplacedError({ kind: SKILLS_COPY });
        return yield* copy.blob(digest);
      },
      Effect.retry({ times: 2, while: (error) => error._tag === "CopyReplacedError" }),
      Effect.catch(unreadable),
    ),
    origin: copies.read(SKILLS_COPY).pipe(
      Effect.map((copy) =>
        copy === null
          ? { kept: false, copy: null }
          : { kept: true, copy: { from: copy.from, confirmedAt: copy.confirmedAt } },
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the copy of the skills.", { cause }).pipe(
          Effect.as({ kept: false, copy: null }),
        ),
      ),
    ),
    changes: Stream.merge(Stream.make(undefined), copies.changes),
  });
};

const notOpen = Effect.fn("SkillSource.notOpen")(() =>
  Effect.fail(new MoorageSkillUnavailableError({ operation: "open" })),
);
const nothing = SkillSource.SkillSource.of({
  forRepository: Effect.fn("SkillSource.forRepository")(() => Effect.succeed(null)),
  files: notOpen,
  fileContent: notOpen,
  origin: Effect.succeed({ kept: false, copy: null }),
  changes: Stream.make(undefined),
});

/** The store on the main server, and its copy on every other. Which one this is can change. */
export const layerSource = Layer.effect(
  SkillSource.SkillSource,
  Effect.gen(function* () {
    const isMain = yield* makeIsMainServer;
    const choice = yield* Effect.serviceOption(MainServerChoice);
    const store = yield* Effect.serviceOption(SkillStore.SkillStore);
    const products = yield* Effect.serviceOption(ProductStore.ProductStore);
    const copies = yield* Effect.serviceOption(ReceivedCopies.ReceivedCopies);
    const home =
      Option.isSome(store) && Option.isSome(products)
        ? yield* SkillSource.makeHome.pipe(
            Effect.provideService(SkillStore.SkillStore, store.value),
            Effect.provideService(ProductStore.ProductStore, products.value),
          )
        : nothing;
    const copied = Option.isSome(copies) ? makeCopied(copies.value) : nothing;
    const now = Effect.map(isMain, (here) => (here ? home : copied));
    return SkillSource.SkillSource.of({
      forRepository: Effect.fn("SkillSource.here.forRepository")((key) =>
        Effect.flatMap(now, (source) => source.forRepository(key)),
      ),
      files: Effect.fn("SkillSource.here.files")((skill) =>
        Effect.flatMap(now, (source) => source.files(skill)),
      ),
      fileContent: Effect.fn("SkillSource.here.fileContent")((digest) =>
        Effect.flatMap(now, (source) => source.fileContent(digest)),
      ),
      origin: Effect.flatMap(now, (source) => source.origin),
      changes: Stream.mergeAll(
        [
          home.changes,
          copied.changes,
          Option.match(choice, { onNone: () => Stream.empty, onSome: ({ changes }) => changes }),
        ],
        { concurrency: "unbounded" },
      ),
    });
  }),
);
