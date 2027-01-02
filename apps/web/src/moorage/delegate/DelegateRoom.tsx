import type { DelegateAccountTarget } from "@t3tools/client-runtime/moorage-delegation";
import { T, Var } from "gt-react";

import { AccountRoom } from "../modelPicker/PickerAccountUsage";

/**
 * How much room a choice has: one account's limit, which gives way before the account's name, or how
 * many accounts have any.
 */
export function DelegateRoom(props: {
  readonly target: Pick<DelegateAccountTarget, "usage" | "room" | "isOut">;
  readonly now: number;
}) {
  const { usage, room, isOut } = props.target;
  if (usage) return <AccountRoom usage={usage} now={props.now} />;
  if (!room) return null;
  if (isOut) {
    return (
      <span className="shrink-0 text-xs text-destructive-foreground">
        <T>All used up</T>
      </span>
    );
  }
  if (room.open === 0) {
    return (
      <span className="shrink-0 text-xs text-warning-foreground">
        <T>All nearly used up</T>
      </span>
    );
  }
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      <span className="max-sm:hidden">
        <T>
          <Var>{room.open}</Var> of <Var>{room.total}</Var> have room
        </T>
      </span>
      <span aria-hidden className="sm:hidden">
        {room.open}/{room.total}
      </span>
    </span>
  );
}
