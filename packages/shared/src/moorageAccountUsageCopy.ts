// oxlint-disable effecttsgo/global-date -- "Today" and "tomorrow" are calendar days in the viewer's zone.
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { msg } from "gt-i18n";
import type { M, Msg } from "gt-i18n";

/** The plain names servers give limits, always in English. */
const LIMIT_NAMES: Partial<
  Record<ServerProviderUsageWindow["kind"], { readonly label: string; readonly name: string | Msg }>
> = {
  session: { label: "Session", name: msg({ context: "name of a usage limit" })`Session` },
  weekly: { label: "Weekly", name: msg({ context: "name of a usage limit" })`Weekly` },
  monthly: { label: "Monthly", name: msg({ context: "name of a usage limit" })`Monthly` },
};

/** A limit's name in the app's language. One only its provider uses stays as it comes. */
export function limitName(
  { kind, label }: Pick<ServerProviderUsageWindow, "kind" | "label">,
  resolve: M,
): string {
  const common = LIMIT_NAMES[kind];
  return common?.label === label ? resolve(common.name) : label;
}

const calendarDay = (at: Date) =>
  Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()) / 86_400_000;

/**
 * When a used-up account is back. A sentence per kind of day, as many languages need another
 * preposition or case before a time, "tomorrow" and a date.
 */
export function outTill(
  resetsAt: string,
  now: number,
  format: {
    readonly time: (iso: string) => string;
    readonly dateAndTime: (iso: string) => string;
  },
  resolve: M,
): string {
  const days = calendarDay(new Date(resetsAt)) - calendarDay(new Date(now));
  if (days > 1) {
    return resolve(
      msg({
        context: "a used-up account; the value is a numeric date and time, such as 1/5 14:00",
      })`Out till ${{ date: format.dateAndTime(resetsAt) }}`,
    );
  }
  const time = format.time(resetsAt);
  return days === 1
    ? resolve(msg({ context: "a used-up account" })`Out till tomorrow at ${{ time }}`)
    : resolve(
        msg({
          context: "a used-up account; the value is a time today, such as 14:00",
        })`Out till ${{ time }}`,
      );
}
