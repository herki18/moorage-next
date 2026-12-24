import { skillNoticeText } from "@t3tools/client-runtime/moorage-skills";
import type { MoorageSkillNotice } from "@t3tools/contracts/moorageSkills";
import { part, plural, useGT, useMessages } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { cn } from "~/lib/utils";

/** What to know about a skill's files, each thing once; the files it is about open under it. */
export function SkillNotices({ notices }: { readonly notices: ReadonlyArray<MoorageSkillNotice> }) {
  const gt = useGT();
  const m = useMessages();
  if (notices.length === 0) return null;
  const codes = [...new Set(notices.map(({ code }) => code))];
  return (
    <ul className="flex flex-col gap-1 text-xs">
      {codes.map((code) => {
        const same = notices.filter((notice) => notice.code === code);
        const [first] = same;
        if (first === undefined) return null;
        const text = skillNoticeText(first, m);
        return (
          <li
            key={code}
            className={cn(
              "flex items-start gap-1.5",
              first.severity === "warning" ? "text-warning-foreground" : "text-muted-foreground",
            )}
          >
            <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            {same.length === 1 ? (
              <span className="min-w-0 wrap-anywhere">
                <span className="font-mono">{first.path}</span>: {text}
              </span>
            ) : (
              <details className="min-w-0">
                <summary className="cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                  {text}{" "}
                  <span className="whitespace-nowrap underline underline-offset-2">
                    {gt`${plural(
                      { count: same.length },
                      {
                        one: part`${{ count: same.length }} file`,
                        other: part`${{ count: same.length }} files`,
                      },
                    )}`}
                  </span>
                </summary>
                <ul className="mt-1 max-h-32 overflow-y-auto font-mono">
                  {same.map(({ path }) => (
                    <li key={path} className="wrap-anywhere">
                      {path}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </li>
        );
      })}
    </ul>
  );
}
