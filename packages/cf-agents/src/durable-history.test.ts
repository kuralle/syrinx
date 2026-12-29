import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { ReasonerMessage } from "@kuralle-syrinx/core";
import { SqliteReasonerSessionStore } from "./durable-history.js";
import { sqlOn } from "./__tests__/sqlite.js";

const REFUND: ReasonerMessage[] = [
  { role: "user", content: "Refund order 7." },
  { role: "assistant", content: "", toolCallId: "c1", toolName: "refund", toolArgs: { order: 7 } },
  { role: "tool", content: '{"refunded":40}', toolCallId: "c1", toolName: "refund" },
];

describe("SqliteReasonerSessionStore", () => {
  it("gives back the tool calls it saved", () => {
    const db = new DatabaseSync(":memory:");
    new SqliteReasonerSessionStore(sqlOn(db)).save("s1", REFUND);
    expect(new SqliteReasonerSessionStore(sqlOn(db)).load("s1")).toEqual(REFUND);
  });

  it("keeps a call that an older version saved, and can add tool calls to it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE syrinx_reasoner_history (session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, tool_call_id TEXT, PRIMARY KEY (session_id, seq));
      INSERT INTO syrinx_reasoner_history VALUES ('s1', 0, 'user', 'Hello', NULL);`);
    const store = new SqliteReasonerSessionStore(sqlOn(db));
    expect(store.load("s1")).toEqual([{ role: "user", content: "Hello" }]);

    store.save("s1", [...store.load("s1"), ...REFUND]);
    expect(store.load("s1")).toEqual([{ role: "user", content: "Hello" }, ...REFUND]);
  });
});
