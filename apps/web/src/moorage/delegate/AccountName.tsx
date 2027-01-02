import { MiddleTruncate } from "../../components/ui/middle-truncate";
import { cn } from "../../lib/utils";

/** One person's accounts often differ only here, as in "cld-name77" and "cld-name78". */
export const ACCOUNT_NAME_TAIL = 5;

/** An account's name, cut in the middle where it has no room. */
export function AccountName(props: {
  readonly name: string;
  readonly className?: string;
  readonly showTitle?: boolean;
}) {
  return (
    <span className={cn("relative inline-flex min-w-0", props.className)}>
      {/* The cut name is in two pieces, which would be read and copied with a break between them. */}
      <span className="sr-only">{props.name}</span>
      <MiddleTruncate
        aria-hidden
        value={props.name}
        tail={ACCOUNT_NAME_TAIL}
        showTitle={props.showTitle ?? true}
        // The two pieces stay in order inside right-to-left text.
        dir="ltr"
        className="select-none"
      />
    </span>
  );
}
