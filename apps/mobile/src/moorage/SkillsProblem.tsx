import { useGT } from "gt-react-native";

import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Notice } from "../components/ui/Notice";
import { useSkillsHome } from "./skillsServer";

/** Why there is nothing to show: no server keeps skills, it is away, or it answered with an error. */
export function SkillsProblem({
  error,
  onRetry,
}: {
  readonly error: string | null;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const { state, name } = useSkillsHome();
  if (state === "none")
    return (
      <EmptyState
        variant="plain"
        title={gt`No server with skills`}
        detail={gt`Connect to the server that keeps your products. An older one needs an update first.`}
      />
    );
  if (state === "away")
    return (
      <EmptyState
        variant="plain"
        title={gt`${{ server: name }} is not connected`}
        detail={gt`It keeps your skills. They show here once it is back.`}
      />
    );
  return (
    <EmptyState
      variant="plain"
      title={gt`Could not load skills`}
      detail={error ?? gt`Try again in a moment.`}
      action={<Button label={gt`Try again`} size="compact" onPress={onRetry} />}
    />
  );
}

/** Says that what shows is an older answer, and why. */
export function SkillsStaleNotice({ error }: { readonly error: string | null }) {
  const gt = useGT();
  const { state, name } = useSkillsHome();
  if (state === "away")
    return (
      <Notice
        tone="warning"
        icon="exclamationmark.triangle"
        message={gt`${{ server: name }} is not connected. This is what it said last, and you can't change it now.`}
      />
    );
  return error === null ? null : (
    <Notice
      tone="warning"
      icon="exclamationmark.triangle"
      title={gt`This may be out of date`}
      message={error}
    />
  );
}
