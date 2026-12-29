import { T, useGT } from "gt-react";
import { useState, type FunctionComponent } from "react";

import { RenderErrorBoundary } from "~/components/RenderErrorBoundary";
import { Button } from "~/components/ui/button";
import { loadOptionalChunk } from "~/lib/chunkReloadGuard";
import { lazyPanel } from "~/lib/lazyPanel";

function CouldNotOpen({ onRetry }: { readonly onRetry: () => void }) {
  const gt = useGT();
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 p-3 text-sm">
      <span className="text-muted-foreground">{gt`Something went wrong.`}</span>
      <Button size="xs" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
      <Button size="xs" variant="ghost" onClick={() => window.location.reload()}>
        <T>Reload app</T>
      </Button>
    </div>
  );
}

/**
 * T3 Code's `lazyPanel`, except that a file that can't be loaded (offline, or replaced by an update)
 * only takes the panel's own place, not the whole page or window. Trying again loads it again.
 */
export function latePanel<Props extends object>(
  load: () => Promise<{ default: FunctionComponent<Props> }>,
) {
  const Panel = lazyPanel(() =>
    // The first file that can't be loaded reloads the whole app, also offline, unless it is an
    // optional one. `lazyPanel` marks the error it gets as required, so it gets one of its own.
    loadOptionalChunk(load).catch((cause: unknown) => {
      throw new Error("A panel could not be loaded.", { cause });
    }),
  );
  return function LatePanel(props: Props) {
    const [tries, setTries] = useState(0);
    return (
      <RenderErrorBoundary
        resetKeys={[tries]}
        fallback={<CouldNotOpen onRetry={() => setTries(tries + 1)} />}
      >
        <Panel {...props} />
      </RenderErrorBoundary>
    );
  };
}
