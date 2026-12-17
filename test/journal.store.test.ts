/**
 * The write log's storage: migration files follow Executor's rules, the schema is what the code
 * reads and writes, entries round-trip, retention caps each account at 500 entries and 90 days,
 * undo claims are exclusive, and query handlers can read but never write.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  LOG_MAX_AGE_MS,
  LOG_MAX_ENTRIES,
  MAX_REQUEST_BYTES,
  boundedJson,
  entryId,
  finishUndo,
  getEntry,
  insertEntry,
  listEntries,
  pruneEntries,
  recordEntry,
  releaseUndo,
  reserveUndo,
  type NewEntry,
} from "../src/journal/store.js";
import { setJournalTestHooks } from "../src/journal/record.js";
import { TestSql, migrationFiles } from "./sqlite.js";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const OWNER = "acc_owner_a";
const OTHER = "acc_owner_b";

let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${String((seq += 1)).padStart(12, "0")}`;

const entry = (overrides: Partial<NewEntry> = {}): NewEntry => ({
  tool: "watchlist.add",
  method: "POST",
  route: "/sync/watchlist",
  request: { path: "/sync/watchlist", body: { movies: [{ ids: { trakt: 1 } }] } },
  outcome: "applied",
  response: { status: 201, added: { movies: 1 } },
  undo: { action: "watchlist.remove", payload: { body: { movies: [{ ids: { trakt: 1 } }] } }, destructive: true },
  irreversibleReason: null,
  ...overrides,
});

afterEach(() => setJournalTestHooks());

/** Strip comments and string literals, then count `;`-separated statements. */
function statementCount(sql: string): number {
  const stripped = sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/'(?:[^']|'')*'/g, "''");
  return stripped.split(";").filter((part) => part.trim() !== "").length;
}

describe("migrations", () => {
  const files = migrationFiles();

  it("are files directly in migrations/, named NNNN_name.sql, numbered 1..n without gaps or duplicates", () => {
    expect(files.map((file) => file.name)).toEqual([
      "0001_create_write_log.sql",
      "0002_index_write_log_owner.sql",
      "0003_index_write_log_created.sql",
    ]);
    expect(files.map((file) => file.order)).toEqual([1, 2, 3]);
  });

  it("hold exactly one statement each, touch no reserved _executor_ tables, and set no PRAGMA", () => {
    for (const file of files) {
      expect(statementCount(file.sql), file.name).toBe(1);
      expect(file.sql, file.name).not.toMatch(/_executor_/i);
      expect(file.sql, file.name).not.toMatch(/\bPRAGMA\b/i);
      expect(file.sql, file.name).not.toMatch(/\r\n/);
    }
  });

  it("apply cleanly in order on an empty database and create the table and indexes", () => {
    const db = new TestSql({ migrate: false });
    for (const file of files) db.db.exec(file.sql);
    const objects = db.db.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'write_log%' ORDER BY name").all();
    expect(objects).toEqual([
      { type: "table", name: "write_log" },
      { type: "index", name: "write_log_created_at" },
      { type: "index", name: "write_log_owner_seq" },
    ]);
    const columns = (db.db.prepare("PRAGMA table_info(write_log)").all() as { name: string }[]).map((column) => column.name);
    expect(columns).toEqual([
      "seq",
      "id",
      "owner",
      "created_at",
      "tool",
      "method",
      "route",
      "request",
      "outcome",
      "response_summary",
      "reversible",
      "undo_action",
      "undo_payload",
      "undo_requires_approval",
      "undo_note",
      "irreversible_reason",
      "undo_state",
      "undone_at",
      "undo_summary",
    ]);
  });

  it("refuse to apply twice (an applied migration is never re-run)", () => {
    const db = new TestSql();
    expect(() => db.db.exec(files[0]!.sql)).toThrow(/already exists/);
  });

  it("use the owner index for listing an account's entries", () => {
    const db = new TestSql();
    const plan = db.db
      .prepare("EXPLAIN QUERY PLAN SELECT id FROM write_log WHERE owner = ? AND created_at >= ? ORDER BY seq DESC LIMIT 20")
      .all(OWNER, 0) as { detail: string }[];
    expect(plan.map((row) => row.detail).join(" ")).toMatch(/write_log_owner_seq/);
  });
});

describe("journal CRUD", () => {
  it("records an entry and reads it back exactly, newest first", () => {
    const db = new TestSql();
    const first = uuid();
    const second = uuid();
    expect(recordEntry(db, OWNER, NOW, first, entry())).toEqual({ reversible: true, undoRequiresApproval: true, undoNote: null, irreversibleReason: null });
    recordEntry(db, OWNER, NOW + 1, second, entry({ tool: "comments.delete", undo: null, irreversibleReason: "gone" }));
    const got = getEntry(db.reader(), OWNER, NOW, first);
    expect(got).toEqual({
      id: first,
      created_at: "2026-12-17T12:00:00.000Z",
      tool: "watchlist.add",
      method: "POST",
      route: "/sync/watchlist",
      request: { path: "/sync/watchlist", body: { movies: [{ ids: { trakt: 1 } }] } },
      outcome: "applied",
      response_summary: { status: 201, added: { movies: 1 } },
      reversible: true,
      undo_action: "watchlist.remove",
      undo_payload: { body: { movies: [{ ids: { trakt: 1 } }] } },
      undo_requires_approval: true,
      undo_note: null,
      irreversible_reason: null,
      undo_state: null,
      undone_at: null,
      undo_summary: null,
      can_undo: true,
    });
    const listed = listEntries(db.reader(), OWNER, NOW, { limit: 10, offset: 0 });
    expect(listed.total).toBe(2);
    expect(listed.entries.map((e) => e.id)).toEqual([second, first]);
    expect(listed.entries[0]).toMatchObject({ reversible: false, can_undo: false, irreversible_reason: "gone", undo_action: null });
  });

  it("partitions entries by account: another account sees nothing", () => {
    const db = new TestSql();
    const id = uuid();
    recordEntry(db, OWNER, NOW, id, entry());
    expect(listEntries(db.reader(), OTHER, NOW, { limit: 10, offset: 0 }).total).toBe(0);
    expect(() => getEntry(db.reader(), OTHER, NOW, id)).toThrow(/No write log entry/);
    expect(reserveUndo(db, OTHER, id)).toBe(false);
  });

  it("filters by tool, reversibility, undone state and time, and pages", () => {
    const db = new TestSql();
    const ids = Array.from({ length: 5 }, uuid);
    recordEntry(db, OWNER, NOW, ids[0]!, entry());
    recordEntry(db, OWNER, NOW + 1, ids[1]!, entry({ tool: "ratings.remove", undo: null, irreversibleReason: "values lost" }));
    recordEntry(db, OWNER, NOW + 2, ids[2]!, entry());
    recordEntry(db, OWNER, NOW + 3, ids[3]!, entry({ tool: "lists.create" }));
    recordEntry(db, OWNER, NOW + 4, ids[4]!, entry());
    expect(reserveUndo(db, OWNER, ids[2]!)).toBe(true);
    finishUndo(db, OWNER, NOW + 5, ids[2]!, "undone", "done", uuid(), entry({ tool: "historyLog.undo", undo: null, irreversibleReason: "undo" }));

    const list = (options: Parameters<typeof listEntries>[3]) => listEntries(db.reader(), OWNER, NOW + 10, options);
    expect(list({ limit: 50, offset: 0, tool: "watchlist.add" }).entries.map((e) => e.id)).toEqual([ids[4], ids[2], ids[0]]);
    expect(list({ limit: 50, offset: 0, reversibleOnly: true }).entries.map((e) => e.id)).toEqual([ids[4], ids[3], ids[0]]);
    expect(list({ limit: 50, offset: 0, includeUndone: false }).entries.map((e) => e.id)).not.toContain(ids[2]);
    expect(list({ limit: 50, offset: 0, since: NOW + 3 }).entries.map((e) => e.tool)).toEqual(["historyLog.undo", "watchlist.add", "lists.create"]);
    const page2 = list({ limit: 2, offset: 2 });
    expect(page2.total).toBe(6);
    expect(page2.entries).toHaveLength(2);
  });

  it("reads through a query's read-only SQL, which refuses writes", () => {
    const db = new TestSql();
    expect(() => db.reader().exec("DELETE FROM write_log")).not.toThrow(); // deletes nothing: no rows
    recordEntry(db, OWNER, NOW, uuid(), entry());
    expect(() => db.reader().exec("DELETE FROM write_log")).toThrow(/read-only/);
    expect(db.rows()).toHaveLength(1);
  });

  it("validates entry IDs", () => {
    expect(entryId("ABCDEF00-0000-4000-8000-000000000001")).toBe("abcdef00-0000-4000-8000-000000000001");
    for (const bad of ["", "1", "x".repeat(36), "00000000-0000-4000-8000-00000000000g", 5, null]) {
      expect(() => entryId(bad), String(bad)).toThrow(/write log entry ID/);
    }
  });

  it("requires a reason for entries without an undo, and defaults one", () => {
    const db = new TestSql();
    const id = uuid();
    recordEntry(db, OWNER, NOW, id, entry({ undo: null, irreversibleReason: null }));
    expect(getEntry(db.reader(), OWNER, NOW, id).irreversible_reason).toBe("No undo is available for this call.");
  });
});

describe("bounded columns", () => {
  it("replaces an oversized request with a clipped marker", () => {
    const big = { body: { notes: "x".repeat(MAX_REQUEST_BYTES * 2) } };
    const text = boundedJson(big, MAX_REQUEST_BYTES)!;
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_REQUEST_BYTES);
    expect(JSON.parse(text)).toMatchObject({ truncated: true, bytes: expect.any(Number) });
    expect(boundedJson({ small: 1 }, MAX_REQUEST_BYTES)).toBe('{"small":1}');
    expect(boundedJson(undefined, 10)).toBeNull();
  });

  it("makes an entry irreversible when its undo payload is too large to keep", () => {
    const db = new TestSql();
    const id = uuid();
    const huge = { body: { movies: Array.from({ length: 3_000 }, (_, i) => ({ ids: { slug: `movie-${"z".repeat(10)}-${i}` } })) } };
    const stored = recordEntry(db, OWNER, NOW, id, entry({ undo: { action: "watchlist.remove", payload: huge, destructive: true } }));
    expect(stored).toMatchObject({ reversible: false, undoRequiresApproval: false });
    expect(getEntry(db.reader(), OWNER, NOW, id)).toMatchObject({ reversible: false, undo_payload: null, irreversible_reason: expect.stringMatching(/too large/) });
  });

  it("strips control characters from stored notes and reasons", () => {
    const db = new TestSql();
    const id = uuid();
    recordEntry(db, OWNER, NOW, id, entry({ undo: null, irreversibleReason: "bad\u0000\u202Ereason" }));
    expect(getEntry(db.reader(), OWNER, NOW, id).irreversible_reason).toBe("badreason");
  });
});

describe("retention", () => {
  it(`keeps only each account's newest ${LOG_MAX_ENTRIES} entries`, () => {
    const db = new TestSql();
    const otherId = uuid();
    recordEntry(db, OTHER, NOW, otherId, entry());
    const ids: string[] = [];
    for (let i = 0; i < LOG_MAX_ENTRIES + 7; i += 1) {
      const id = uuid();
      ids.push(id);
      recordEntry(db, OWNER, NOW + i, id, entry());
    }
    const listed = listEntries(db.reader(), OWNER, NOW + 1_000, { limit: 1_000, offset: 0 });
    expect(listed.total).toBe(LOG_MAX_ENTRIES);
    expect(listed.entries.at(-1)?.id).toBe(ids[7]);
    expect(() => getEntry(db.reader(), OWNER, NOW + 1_000, ids[6]!)).toThrow(/No write log entry/);
    // Another account's entries are not evicted by this account's volume.
    expect(getEntry(db.reader(), OTHER, NOW + 1_000, otherId).id).toBe(otherId);
    expect(db.rows()).toHaveLength(LOG_MAX_ENTRIES + 1);
  });

  it("deletes entries older than 90 days, for every account, on the next insert", () => {
    const db = new TestSql();
    const old = uuid();
    const oldOther = uuid();
    const fresh = uuid();
    recordEntry(db, OWNER, NOW - LOG_MAX_AGE_MS - 1, old, entry());
    recordEntry(db, OTHER, NOW - LOG_MAX_AGE_MS - 1, oldOther, entry());
    recordEntry(db, OWNER, NOW - LOG_MAX_AGE_MS + 60_000, fresh, entry());
    expect(db.rows()).toHaveLength(3);
    recordEntry(db, OWNER, NOW, uuid(), entry());
    expect(db.rows().map((row) => row.id)).not.toContain(old);
    expect(db.rows().map((row) => row.id)).not.toContain(oldOther);
    expect(db.rows().map((row) => row.id)).toContain(fresh);
  });

  it("never returns entries past 90 days even before a prune runs", () => {
    const db = new TestSql();
    const id = uuid();
    recordEntry(db, OWNER, NOW, id, entry());
    const later = NOW + LOG_MAX_AGE_MS + 1;
    expect(listEntries(db.reader(), OWNER, later, { limit: 10, offset: 0 }).total).toBe(0);
    expect(() => getEntry(db.reader(), OWNER, later, id)).toThrow(/No write log entry/);
  });

  it("prunes inside the insert transaction and reports what it deleted", () => {
    const db = new TestSql();
    recordEntry(db, OWNER, NOW - LOG_MAX_AGE_MS - 5, uuid(), entry());
    const deleted = db.transaction((tx) => pruneEntries(tx, OWNER, NOW));
    expect(deleted).toBe(1);
  });
});

describe("undo claims", () => {
  it("lets exactly one caller claim an entry, and only a reversible, not-undone one", () => {
    const db = new TestSql();
    const id = uuid();
    const irreversible = uuid();
    recordEntry(db, OWNER, NOW, id, entry());
    recordEntry(db, OWNER, NOW, irreversible, entry({ undo: null, irreversibleReason: "no" }));
    expect(reserveUndo(db, OWNER, irreversible)).toBe(false);
    expect(reserveUndo(db, OWNER, id)).toBe(true);
    expect(reserveUndo(db, OWNER, id)).toBe(false);
    expect(getEntry(db.reader(), OWNER, NOW, id)).toMatchObject({ undo_state: "undoing", can_undo: false });
    releaseUndo(db, OWNER, id);
    expect(getEntry(db.reader(), OWNER, NOW, id)).toMatchObject({ undo_state: null, can_undo: true });
  });

  it("finishes an undo and records the audit entry in one transaction", () => {
    const db = new TestSql();
    const id = uuid();
    const audit = uuid();
    recordEntry(db, OWNER, NOW, id, entry());
    reserveUndo(db, OWNER, id);
    finishUndo(db, OWNER, NOW + 10, id, "undone", "Removed 1 item.", audit, entry({ tool: "historyLog.undo", undo: null, irreversibleReason: "an undo" }));
    expect(getEntry(db.reader(), OWNER, NOW, id)).toMatchObject({
      undo_state: "undone",
      undone_at: new Date(NOW + 10).toISOString(),
      undo_summary: "Removed 1 item.",
      can_undo: false,
    });
    expect(reserveUndo(db, OWNER, id)).toBe(false);
    expect(getEntry(db.reader(), OWNER, NOW, audit)).toMatchObject({ tool: "historyLog.undo", reversible: false });
  });

  it("rolls back the whole finish when the audit insert fails", () => {
    const db = new TestSql();
    const id = uuid();
    recordEntry(db, OWNER, NOW, id, entry());
    reserveUndo(db, OWNER, id);
    // Same audit ID as the original violates the UNIQUE constraint.
    expect(() => finishUndo(db, OWNER, NOW, id, "undone", "x", id, entry())).toThrow();
    expect(getEntry(db.reader(), OWNER, NOW, id).undo_state).toBe("undoing");
  });

  it("refuses an awaiting transaction callback, as Executor does", () => {
    const db = new TestSql();
    expect(() => db.transaction((tx) => Promise.resolve(insertEntry(tx, OWNER, NOW, uuid(), entry())) as never)).toThrow(/cannot await/);
    expect(db.rows()).toHaveLength(0);
  });
});
