import { describe, expect, it } from "vite-plus/test";
import {
  effectiveHiddenNavigationTabs,
  overflowNavigationTabs,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(
      ["usage", "pullRequests"],
      "threads",
      "pullRequests",
      ["builds"],
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "work", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues", ["builds"]);
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "work",
      "pullRequests",
      "usage",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues", ["builds"]),
      ),
    ).toEqual(["threads", "work", "usage"]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs([], "threads", "issues", ["builds"]),
      ),
    ).toEqual(["threads", "work", "issues", "usage"]);
  });

  it("places builds after usage in overflow when installed and hides it when unavailable", () => {
    const installed = effectiveHiddenNavigationTabs([], "threads", "pullRequests", []);
    expect(visibleNavigationTabs(undefined, installed)).toEqual([
      "threads",
      "work",
      "pullRequests",
      "usage",
    ]);
    expect(overflowNavigationTabs(undefined, installed)).toEqual(["builds"]);

    const notInstalled = effectiveHiddenNavigationTabs([], "threads", "pullRequests", ["builds"]);
    expect(overflowNavigationTabs(undefined, notInstalled)).toEqual([]);
  });
});
