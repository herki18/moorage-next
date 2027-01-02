import { useAtom } from "@effect/atom-react";
import {
  ALL_SCOPE,
  findWorkScope,
  type ProductEntry,
  type ProjectEntry,
  type WorkRow,
} from "@t3tools/client-runtime/moorage-work-shapes";
import * as Atom from "effect/reactivity/Atom";

const allProjects = (products: ReadonlyArray<ProductEntry>) =>
  products.flatMap((product) => product.projects);

export const findProject = (
  products: ReadonlyArray<ProductEntry>,
  slug: string,
): ProjectEntry | undefined => allProjects(products).find((project) => project.slug === slug);

/** Work with the Project each row and Milestone belongs to: one Project's, a Product's, or all of it. */
export function workInScope(products: ReadonlyArray<ProductEntry>, slug: string) {
  const scoped = findWorkScope(products, slug)?.projects ?? allProjects(products);
  return {
    rows: scoped
      .flatMap((project) => project.items.map((row) => ({ project, row })))
      .sort((left, right) => left.row.hoursAgo - right.row.hoursAgo),
    milestones: scoped.flatMap((project) =>
      project.milestones.map((milestone) => ({
        project,
        milestone,
        members: project.items.filter((row) => milestone.numbers.includes(row.number)),
      })),
    ),
  };
}

/** As web colours them: violet needs your yes, green needs your check or is done. */
export const STATE_COLOR: Record<WorkRow["state"], string> = {
  proposed: "#8b5cf6",
  accepted: "#3b82f6",
  in_progress: "#f59e0b",
  landed: "#10b981",
  on_dev: "#10b981",
  released: "#10b981",
  done: "#10b981",
  rejected: "#9ca3af",
};

const NOTE_LINES = 6;
const NOTE_LENGTH = 280;

/** The start of a long note, ended at a word. One that is only a little longer stays whole. */
export function shortened(text: string) {
  const lines = text.trim().split("\n");
  const start = lines.slice(0, lines.length > NOTE_LINES + 2 ? NOTE_LINES : undefined).join("\n");
  if (start.length <= NOTE_LENGTH * 1.3)
    return lines.length > NOTE_LINES + 2 ? `${start.trimEnd()}…` : text;
  return `${start.slice(0, NOTE_LENGTH).replace(/\s+\S*$/, "")}…`;
}

export type WorkView = "items" | "milestones";
export type WorkSection = "work" | "skills";

const scopeAtom = Atom.make<{ readonly slug: string; readonly view: WorkView }>({
  slug: ALL_SCOPE,
  view: "items",
}).pipe(Atom.keepAlive);

const groupedAtom = Atom.make(false).pipe(Atom.keepAlive);

const sectionAtom = Atom.make<WorkSection>("work").pipe(Atom.keepAlive);

/** The scope and view the Work tab shows, kept while other tabs are open. */
export function useWorkScope() {
  return useAtom(scopeAtom);
}

/** Whether the Work tab lists its items under their Features, kept while other tabs are open. */
export function useWorkGrouped() {
  return useAtom(groupedAtom);
}

/** Whether the Work tab is currently showing Work items/milestones or Moorage Skills. */
export function useWorkSection() {
  return useAtom(sectionAtom);
}
