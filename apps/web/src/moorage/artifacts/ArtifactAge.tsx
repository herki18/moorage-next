import { useRelativeTimeState } from "~/hooks/useRelativeTimeState";

/** How long ago something was, kept right while it stays on screen. */
export function ArtifactAge({
  at,
  full = false,
}: {
  readonly at: string;
  /** "5m ago" instead of "5m". */
  readonly full?: boolean;
}) {
  const age = useRelativeTimeState(at);
  if (age.status !== "relative") return null;
  return full ? age.label : age.value;
}
