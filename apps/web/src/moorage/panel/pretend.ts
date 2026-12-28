/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { toastManager } from "~/components/ui/toast";

/**
 * Stands in for anything the prototype can't do yet. Show what calls it only where `IS_DEV_VERSION`:
 * in an installed version a person would wait for something that never started.
 */
export const pretend = (title: string) =>
  toastManager.add({ type: "success", title, description: "Prototype: nothing is saved yet." });
