import type { ReasonerMessage, ReasonerSessionStore } from "@kuralle-syrinx/core";

export type SqlTag = <T = Record<string, unknown>>(
  strings: TemplateStringsArray,
  ...values: (string | number | boolean | null)[]
) => T[];

interface HistoryRow {
  role: string;
  content: string;
  tool_call_id: string | null;
  tool_name: string | null;
  tool_args: string | null;
}

interface HandleRow {
  handle: string;
}

export class SqliteReasonerSessionStore implements ReasonerSessionStore {
  constructor(private readonly sql: SqlTag) {
    this.sql`CREATE TABLE IF NOT EXISTS syrinx_reasoner_history (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_call_id TEXT,
      tool_name TEXT,
      tool_args TEXT,
      PRIMARY KEY (session_id, seq)
    )`;
    const columns = this.sql<{ name: string }>`PRAGMA table_info(syrinx_reasoner_history)`.map(({ name }) => name);
    if (!columns.includes("tool_name")) {
      this.sql`ALTER TABLE syrinx_reasoner_history ADD COLUMN tool_name TEXT`;
      this.sql`ALTER TABLE syrinx_reasoner_history ADD COLUMN tool_args TEXT`;
    }
    this.sql`CREATE TABLE IF NOT EXISTS syrinx_resume_handle (
      session_id TEXT PRIMARY KEY,
      handle TEXT NOT NULL
    )`;
  }

  load(sessionId: string): readonly ReasonerMessage[] {
    const rows = this.sql<HistoryRow>`
      SELECT role, content, tool_call_id, tool_name, tool_args FROM syrinx_reasoner_history
      WHERE session_id = ${sessionId} ORDER BY seq ASC`;
    return rows.map((row) => ({
      role: row.role as ReasonerMessage["role"],
      content: row.content,
      ...(row.tool_call_id ? { toolCallId: row.tool_call_id } : {}),
      ...(row.tool_name ? { toolName: row.tool_name } : {}),
      ...(row.tool_args ? { toolArgs: JSON.parse(row.tool_args) as Record<string, unknown> } : {}),
    }));
  }

  save(sessionId: string, messages: readonly ReasonerMessage[]): void {
    const saved = this.load(sessionId);
    let unchanged = 0;
    while (unchanged < saved.length && isSameMessage(saved[unchanged], messages[unchanged])) unchanged += 1;
    this.sql`DELETE FROM syrinx_reasoner_history WHERE session_id = ${sessionId} AND seq >= ${unchanged}`;
    messages.slice(unchanged).forEach((message, offset) => {
      const seq = unchanged + offset;
      const { role, content, toolCallId = null, toolName = null, toolArgs } = message;
      this.sql`INSERT INTO syrinx_reasoner_history (session_id, seq, role, content, tool_call_id, tool_name, tool_args)
        VALUES (${sessionId}, ${seq}, ${role}, ${content}, ${toolCallId}, ${toolName}, ${toolArgs ? JSON.stringify(toolArgs) : null})`;
    });
  }

  clear(sessionId: string): void {
    this.sql`DELETE FROM syrinx_reasoner_history WHERE session_id = ${sessionId}`;
    this.sql`DELETE FROM syrinx_resume_handle WHERE session_id = ${sessionId}`;
  }

  loadResumeHandle(sessionId: string): string | undefined {
    const rows = this.sql<HandleRow>`
      SELECT handle FROM syrinx_resume_handle WHERE session_id = ${sessionId}`;
    return rows[0]?.handle;
  }

  saveResumeHandle(sessionId: string, handle: string): void {
    this.sql`DELETE FROM syrinx_resume_handle WHERE session_id = ${sessionId}`;
    this.sql`INSERT INTO syrinx_resume_handle (session_id, handle) VALUES (${sessionId}, ${handle})`;
  }
}

function isSameMessage(left: ReasonerMessage | undefined, right: ReasonerMessage | undefined): boolean {
  return left?.role === right?.role && left?.content === right?.content && left?.toolCallId === right?.toolCallId;
}
