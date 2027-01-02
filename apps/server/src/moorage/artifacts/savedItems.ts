import { OrchestrationV2TurnItemJson } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProgressBuffer from "../../orchestration-v2/ProgressBuffer.ts";

const decodeItem = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));

/**
 * The replies and tool calls saved since an event. T3 Code never stores those of a turn at work as
 * events, so once they are out of its memory the events alone don't tell of them. Can also return
 * some from shortly before.
 */
export const itemsSavedSince = Effect.fn("savedItems.itemsSavedSince")(function* (
  sequence: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* ProgressBuffer.flush(sql);
  const [last] = yield* sql<{ readonly at: string }>`
    SELECT occurred_at AS "at" FROM orchestration_events
    WHERE sequence <= ${sequence} ORDER BY sequence DESC LIMIT 1
  `.pipe(NodeSqliteClient.readOnly);
  // Providers set the times of items, so they don't follow the order of events exactly.
  const since =
    last === undefined
      ? ""
      : DateTime.formatIso(DateTime.subtract(DateTime.makeUnsafe(last.at), { minutes: 1 }));
  const rows = yield* sql<{ readonly payload: string }>`
    SELECT item.payload_json AS "payload"
    FROM orchestration_v2_projection_threads AS thread
    JOIN orchestration_v2_projection_turn_items AS item ON item.thread_id = thread.thread_id
    WHERE thread.last_sequence > ${sequence}
      AND item.inline_work_output >= 0
      AND item.type IN ('assistant_message', 'dynamic_tool')
      AND item.updated_at >= ${since}
    ORDER BY item.updated_at
  `.pipe(NodeSqliteClient.readOnly);
  const items = yield* Effect.forEach(rows, ({ payload }) => Effect.option(decodeItem(payload)));
  return items.flatMap((item) => (item._tag === "Some" ? [item.value] : []));
});
