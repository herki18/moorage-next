import { useAtomValue } from "@effect/atom-react";
import type { BuildLogChunkEntry } from "@t3tools/client-runtime/state/builds";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react";
import { memo, useEffect, useRef } from "react";

import { buildsEnvironment } from "../../state/builds";

const BOTTOM_STICK_THRESHOLD_PX = 24;

const BuildLogChunkSpan = memo(function BuildLogChunkSpan({
  chunk,
}: {
  readonly chunk: BuildLogChunkEntry;
}) {
  return <span data-build-log-offset={chunk.offset}>{chunk.text}</span>;
});

export function BuildLogPanel({
  environmentId,
  buildId,
}: {
  readonly environmentId: EnvironmentId;
  readonly buildId: number;
}) {
  const gt = useGT();
  const result = useAtomValue(buildsEnvironment.log({ environmentId, input: { buildId } }));
  const logView = AsyncResult.getOrElse(result, () => null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const atBottomRef = useRef(true);

  const nextOffset = logView?.nextOffset ?? 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- imperative DOM scroll-to-bottom for live log follow when the user is pinned to the bottom
  useEffect(() => {
    const element = preRef.current;
    if (nextOffset < 0 || element === null || !atBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [nextOffset]);

  const handleScroll = () => {
    const element = preRef.current;
    if (element === null) return;
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    atBottomRef.current = distanceFromBottom <= BOTTOM_STICK_THRESHOLD_PX;
  };

  if (result._tag === "Failure" && logView === null) {
    return (
      <div className="mt-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <T>Could not load build log.</T>
      </div>
    );
  }

  if (logView === null) {
    return (
      <div className="mt-2 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <T>Loading log…</T>
      </div>
    );
  }

  return (
    <div className="mt-2 space-y-1">
      {logView.truncated ? (
        <p className="text-2xs text-muted-foreground">
          <T>Showing the last 2 MB</T>
        </p>
      ) : null}
      <pre
        ref={preRef}
        onScroll={handleScroll}
        aria-label={gt`Build log`}
        className="max-h-64 overflow-auto rounded-lg border bg-muted/50 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre text-foreground"
      >
        {logView.chunks.length === 0 ? (
          <span className="text-muted-foreground">
            {logView.eof ? gt`No output recorded.` : gt`Waiting for output…`}
          </span>
        ) : (
          logView.chunks.map((chunk) => <BuildLogChunkSpan key={chunk.id} chunk={chunk} />)
        )}
      </pre>
    </div>
  );
}
