/**
 * An in-memory stand-in for Executor's app SQLite (`ctx.sql`), on node:sqlite, built by running
 * the real files in `migrations/` the way Executor does: in number order, one file at a time. It
 * enforces the host's rules: synchronous transactions only (a Promise result is refused), no
 * nesting, at most 100 bound values per statement, no `_executor_` tables, read-only access
 * for queries (every statement rolls back, and one that changes rows fails), and, through
 * `bind(signal)` / `reader(signal)`, no statements at all once the tool call's `ctx.signal` has
 * aborted (cancelled or timed out), as Executor's `ctx.sql` refuses them then.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlCursor, SqlReader, SqlRow, SqlTransaction, SqlValue } from "apps";

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "migrations");

/** Migration files in the order Executor applies them (by their leading number). */
export function migrationFiles(): { name: string; order: number; sql: string }[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => name.endsWith(".sql"))
    .map((name) => {
      const match = /^(\d+)_[A-Za-z0-9_-]+\.sql$/.exec(name);
      if (match === null) throw new Error(`Migration ${name} does not match NNNN_name.sql`);
      return { name, order: Number(match[1]), sql: readFileSync(join(MIGRATIONS_DIR, name), "utf8") };
    })
    .sort((a, b) => a.order - b.order);
}

function cursor<Row extends SqlRow>(rows: Row[], written: number): SqlCursor<Row> {
  return {
    columnNames: rows[0] ? Object.keys(rows[0]) : [],
    rowsRead: rows.length,
    rowsWritten: written,
    toArray: () => [...rows],
    one: () => {
      if (rows.length !== 1) throw new Error(`Expected exactly one row, but the statement returned ${rows.length}.`);
      return rows[0] as Row;
    },
    [Symbol.iterator]: () => rows[Symbol.iterator](),
  };
}

const returnsRows = (query: string): boolean => /^\s*(SELECT|WITH|PRAGMA)\b/i.test(query) || /\bRETURNING\b/i.test(query);

/** The error a statement gets after the tool call's signal aborted. */
export const ABORTED_SQL_MESSAGE = "ctx.sql refuses statements: the tool call was cancelled or timed out.";

const checkSignal = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted === true) throw new Error(ABORTED_SQL_MESSAGE);
};

export class TestSql implements Sql {
  readonly db: DatabaseSync;
  private inTransaction = false;
  /** Every statement run through the app API, for assertions. */
  readonly statements: string[] = [];
  /** Make the next statement throw, to test failure handling. */
  failNext: Error | undefined;

  constructor(options: { migrate?: boolean } = {}) {
    this.db = new DatabaseSync(":memory:");
    if (options.migrate !== false) for (const file of migrationFiles()) this.db.exec(file.sql);
  }

  exec<Row extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<Row> {
    if (this.failNext !== undefined) {
      const error = this.failNext;
      this.failNext = undefined;
      throw error;
    }
    if (bindings.length > 100) throw new Error("A statement can bind at most 100 values.");
    if (/\b_executor_/i.test(query)) throw new Error("Tables starting with _executor_ are reserved.");
    this.statements.push(query);
    const statement = this.db.prepare(query);
    const values = bindings as Array<string | number | null>;
    if (returnsRows(query)) return cursor(statement.all(...values) as Row[], 0);
    const result = statement.run(...values);
    return cursor<Row>([], Number(result.changes));
  }

  transaction<T>(work: (tx: SqlTransaction) => T): T {
    if (this.inTransaction) throw new Error("ctx.sql.transaction(...) cannot be nested.");
    this.inTransaction = true;
    this.db.exec("BEGIN");
    try {
      const result = work(this);
      if (result !== null && typeof result === "object" && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("ctx.sql.transaction(...) callbacks are synchronous and cannot await.");
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  /**
   * What a mutation handler gets: this database, refusing every statement (inside a transaction
   * too) once `signal` has aborted. Calls go through `this.exec` / `this.transaction` at call
   * time, so tests that replace those still see them.
   */
  bind(signal: AbortSignal): Sql {
    const tx: SqlTransaction = {
      exec: <Row extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<Row> => {
        checkSignal(signal);
        return this.exec<Row>(query, ...bindings);
      },
    };
    return {
      exec: tx.exec,
      transaction: <T>(work: (tx: SqlTransaction) => T): T => {
        checkSignal(signal);
        return this.transaction(() => work(tx));
      },
    } as Sql;
  }

  /**
   * What a query handler gets: every statement rolls back, and one that changed rows fails. With
   * a `signal`, statements are refused once it has aborted.
   */
  reader(signal?: AbortSignal): SqlReader {
    return {
      exec: <Row extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<Row> => {
        checkSignal(signal);
        this.db.exec("BEGIN");
        const before = Number((this.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
        try {
          const result = this.exec<Row>(query, ...bindings);
          const after = Number((this.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
          if (after !== before) throw new Error("Queries are read-only. Change data from a mutation.");
          return result;
        } finally {
          this.db.exec("ROLLBACK");
        }
      },
    };
  }

  /** Rows in the write log, for assertions (bypasses the app API). */
  rows(where = "1=1", ...bindings: Array<string | number | null>): Record<string, unknown>[] {
    return this.db.prepare(`SELECT * FROM write_log WHERE ${where} ORDER BY seq`).all(...bindings) as Record<string, unknown>[];
  }
}
