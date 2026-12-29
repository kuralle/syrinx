import type { DatabaseSync } from "node:sqlite";
import type { SqlTag } from "../durable-history.js";

export const sqlOn = (db: DatabaseSync): SqlTag =>
  ((strings: TemplateStringsArray, ...values: Array<string | number | null>) =>
    db.prepare(strings.join("?")).all(...values)) as SqlTag;
