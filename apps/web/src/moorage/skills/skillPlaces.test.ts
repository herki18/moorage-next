import {
  placesFixedToHead,
  projectsWithSkill,
  skillNextMessageText,
  skillStateOnPage,
  skillTrialText,
} from "@t3tools/client-runtime/moorage-skills";
import type {
  MoorageResolvedSkill,
  MoorageSkillBinding,
  MoorageSkillSummary,
} from "@t3tools/contracts/moorageSkills";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { findWorkScope, productScope, type ProductEntry } from "../products/data";
import { isOnPage, skillsOfThread } from "./skillPlaces";

const project = (slug: string, product: string) =>
  ({ slug, name: slug, product }) as ProductEntry["projects"][number];
const PRODUCTS = [
  { slug: "shop", name: "Shop", projects: [project("web", "Shop"), project("api", "Shop")] },
  { slug: "lab", name: "Lab", projects: [project("probe", "Lab")] },
] as unknown as ReadonlyArray<ProductEntry>;

const page = (slug: string) => findWorkScope(PRODUCTS, slug)!;
const ALL = page("all");
const SHOP = page(productScope({ slug: "shop" }));

const skill = (
  scope: MoorageSkillSummary["scope"],
  ...bindings: ReadonlyArray<
    Pick<MoorageSkillBinding, "target" | "mode"> & { readonly pinnedRev?: number }
  >
) =>
  ({
    scope,
    headRev: 3,
    retiredAt: null,
    bindings: bindings.map((binding) => ({ pinnedRev: null, ...binding, revision: 1 })),
  }) as unknown as MoorageSkillSummary;

describe("where a skill is on", () => {
  it("says so for everything, a product and a project", () => {
    const shared = skill(
      { kind: "shared" },
      { target: { kind: "product", slug: "shop" }, mode: "listed" },
      { target: { kind: "project", slug: "api" }, mode: "off" },
    );
    expect(projectsWithSkill(shared, PRODUCTS).map(({ slug }) => slug)).toEqual(["web"]);
    expect(skillStateOnPage(shared, ALL, PRODUCTS)).toEqual({ mode: "off", projects: 1, rev: 3 });
    expect(skillStateOnPage(shared, SHOP, PRODUCTS)).toEqual({
      mode: "listed",
      projects: 0,
      rev: 3,
    });
    expect(skillStateOnPage(shared, page("api"), PRODUCTS)).toEqual({
      mode: "off",
      projects: 0,
      rev: 3,
    });

    const held = skill(
      { kind: "shared" },
      { target: { kind: "everywhere" }, mode: "listed" },
      { target: { kind: "project", slug: "api" }, mode: "listed", pinnedRev: 2 },
    );
    expect(skillStateOnPage(held, page("api"), PRODUCTS).rev).toBe(2);
    expect(skillStateOnPage(held, SHOP, PRODUCTS).rev).toBe(3);
    expect(skillNextMessageText(held, PRODUCTS, mSource)).toBe(
      "2 projects get it with their next message: web, probe",
    );

    const tried = {
      ...skill({ kind: "shared" }, { target: { kind: "everywhere" }, mode: "listed" }),
      trial: { project: "api", rev: 2 },
    };
    expect(skillStateOnPage(tried, page("api"), PRODUCTS).rev).toBe(3);
    expect(skillStateOnPage(tried, page("web"), PRODUCTS).rev).toBe(2);
    expect(skillStateOnPage(tried, ALL, PRODUCTS).rev).toBe(2);
    expect(skillTrialText(tried, PRODUCTS, mSource)).toContain("only for api");
    expect(skillNextMessageText(tried, PRODUCTS, mSource)).toContain("Only api gets it");
    const elsewhere = { ...tried, scope: { kind: "product", slug: "lab" } as const };
    expect(skillTrialText(elsewhere, PRODUCTS, mSource)).toContain("No project gets version 3");
    const fixed = {
      ...tried,
      bindings: skill(
        { kind: "shared" },
        { target: { kind: "project", slug: "web" }, mode: "listed", pinnedRev: 3 },
      ).bindings,
    };
    expect(placesFixedToHead(fixed, 1)).toEqual([]);
    expect(placesFixedToHead(fixed, 2)).toEqual([{ kind: "project", slug: "web" }]);

    const asked = skill(
      { kind: "product", slug: "shop" },
      { target: { kind: "product", slug: "shop" }, mode: "on_request" },
    );
    expect(skillStateOnPage(asked, ALL, PRODUCTS)).toEqual({
      mode: "on_request",
      projects: 0,
      rev: 3,
    });
  });

  it("leaves out a project the skill may not be on in, whatever is still set there", () => {
    const moved = skill(
      { kind: "product", slug: "shop" },
      { target: { kind: "project", slug: "probe" }, mode: "listed" },
    );
    expect(projectsWithSkill(moved, PRODUCTS)).toEqual([]);
  });

  it("keeps another project's skills and suggestions off the page", () => {
    expect(isOnPage({ kind: "project", slug: "probe" }, SHOP)).toBe(false);
    expect(isOnPage({ kind: "project", slug: "api" }, page("web"))).toBe(false);
    expect(isOnPage({ kind: "project", slug: "api" }, SHOP)).toBe(true);
    expect(isOnPage({ kind: "shared" }, page("web"))).toBe(true);
  });
});

it("shows what a thread's next turn changes, also a skill that goes away", () => {
  const next = (name: string, effectiveRev: number) =>
    ({ name, effectiveRev }) as MoorageResolvedSkill;
  const rows = skillsOfThread({
    given: [
      { name: "release", rev: 2 },
      { name: "deploy", rev: 5 },
    ],
    skills: [next("release", 3), next("triage", 1)],
  });
  expect(rows.map(({ name, given, next: to }) => [name, given, to?.effectiveRev ?? null])).toEqual([
    ["release", 2, 3],
    ["triage", null, 1],
    ["deploy", 5, null],
  ]);
});
