import { Database, type Statement } from "bun:sqlite";
import type { Adapter, Change, Table } from "../../sdk/types.ts";
import {
  bindValueParams,
  compareCodeUnits,
  decodeKey,
  decodeRow,
  encodedValuesEqual,
  encodeKey,
  encodeRow,
  encodeRowFromEncoded,
  sqliteTypeOf,
  type DecodedRow,
  type EncodedValue,
  type SQLiteValue,
} from "./codec.ts";
import {
  quoteIdent,
  validateAndInspectTables,
  type ValidatedSchema,
  type ValidatedTable,
} from "./schema.ts";

interface TableStatements {
  selectAll: Statement;
  countByKey: Statement;
  insert: Statement;
  update: Statement | null;
  deleteByKey: Statement;
}

interface ParsedChange {
  canonicalKey: string;
  table: ValidatedTable;
  keyValues: SQLiteValue[];
  rowValues: SQLiteValue[] | null;
}

const VALUE_EXPR = "CASE ? WHEN 1 THEN CAST(? AS REAL) ELSE ? END";

function buildWhereClause(keys: readonly string[]): string {
  return keys
    .map((k) => {
      const q = quoteIdent(k);
      return `${q} IS (${VALUE_EXPR}) AND typeof(${q}) = ?`;
    })
    .join(" AND ");
}

function buildWhereParams(keyValues: readonly SQLiteValue[]): unknown[] {
  const params: unknown[] = [];
  for (let i = 0; i < keyValues.length; i++) {
    const v = keyValues[i];
    const [isReal, realVal, otherVal] = bindValueParams(v);
    params.push(isReal, realVal, otherVal, sqliteTypeOf(v));
  }
  return params;
}

function buildValueParams(values: readonly SQLiteValue[]): unknown[] {
  const params: unknown[] = [];
  for (let i = 0; i < values.length; i++) {
    const [isReal, realVal, otherVal] = bindValueParams(values[i]);
    params.push(isReal, realVal, otherVal);
  }
  return params;
}

function columnsMatchExact(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY";
}

export class SQLiteAdapter implements Adapter {
  readonly adapterKind = 'sqlite';
  private readonly db: Database;
  private readonly schema: ValidatedSchema;
  private readonly stmts: Map<string, TableStatements>;
  private closed = false;

  constructor(filename: string, tables: Table[]) {
    if (typeof filename !== "string" || filename.length === 0 || filename.includes("\0")) {
      throw new Error("filename must be a non-empty string without NUL bytes");
    }

    this.db = new Database(filename, { safeIntegers: true, create: false });
    this.stmts = new Map();

    try {
      this.db.run("PRAGMA foreign_keys = ON");
      this.db.run("PRAGMA busy_timeout = 5000");

      this.schema = validateAndInspectTables(this.db, tables);
      for (const table of this.schema.scanOrder) {
        this.stmts.set(table.name, this.prepareTableStatements(table));
      }
    } catch (err) {
      this.closeQuietly();
      throw err;
    }
  }

  private prepareTableStatements(table: ValidatedTable): TableStatements {
    const quotedTable = quoteIdent(table.name);
    const quotedAllCols = table.sortedColumns.map(quoteIdent).join(", ");
    const whereClause = buildWhereClause(table.keys);

    const selectAll = this.db.query(`SELECT ${quotedAllCols} FROM ${quotedTable}`);
    const countByKey = this.db.query(`SELECT COUNT(*) FROM ${quotedTable} WHERE ${whereClause}`);

    const insertPlaceholders = table.sortedColumns.map(() => VALUE_EXPR).join(", ");
    const insert = this.db.query(
      `INSERT INTO ${quotedTable} (${quotedAllCols}) VALUES (${insertPlaceholders})`,
    );

    let update: Statement | null = null;
    if (table.nonKeyColumns.length > 0) {
      const setClause = table.nonKeyColumns
        .map((c) => `${quoteIdent(c)} = ${VALUE_EXPR}`)
        .join(", ");
      update = this.db.query(`UPDATE ${quotedTable} SET ${setClause} WHERE ${whereClause}`);
    }

    const deleteByKey = this.db.query(`DELETE FROM ${quotedTable} WHERE ${whereClause}`);

    return { selectAll, countByKey, insert, update, deleteByKey };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("SQLiteAdapter is closed");
    }
  }

  private closeQuietly(): void {
    this.closed = true;
    for (const s of this.stmts.values()) {
      try { s.selectAll.finalize(); } catch { /* ignore */ }
      try { s.countByKey.finalize(); } catch { /* ignore */ }
      try { s.insert.finalize(); } catch { /* ignore */ }
      try { s.update?.finalize(); } catch { /* ignore */ }
      try { s.deleteByKey.finalize(); } catch { /* ignore */ }
    }
    this.stmts.clear();
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  scan(): Record<string, string> {
    this.assertOpen();

    const readSnapshot = this.db.transaction(() => {
      const out: Record<string, string> = {};

      for (const table of this.schema.scanOrder) {
        const stmt = this.stmts.get(table.name)!.selectAll;
        const rawRows = stmt.values() as SQLiteValue[][];
        const entries: Array<[string, string]> = new Array(rawRows.length);
        const seenKeys = new Set<string>();

        for (let i = 0; i < rawRows.length; i++) {
          const row = rawRows[i];
          const keyVals: SQLiteValue[] = new Array(table.keyColumnIndexes.length);
          for (let k = 0; k < table.keyColumnIndexes.length; k++) {
            keyVals[k] = row[table.keyColumnIndexes[k]];
          }
          const encodedKey = encodeKey(table.name, keyVals);
          if (seenKeys.has(encodedKey)) {
            throw new Error(
              `Duplicate natural key detected during scan in table "${table.name}": ${encodedKey}`,
            );
          }
          seenKeys.add(encodedKey);
          const encodedValue = encodeRow(table.name, table.sortedColumns, row);
          entries[i] = [encodedKey, encodedValue];
        }

        entries.sort((a, b) => compareCodeUnits(a[0], b[0]));
        for (let i = 0; i < entries.length; i++) {
          out[entries[i][0]] = entries[i][1];
        }
      }

      return out;
    });

    return readSnapshot();
  }

  apply(changes: Change[]): void {
    this.assertOpen();
    if (!Array.isArray(changes)) {
      throw new Error("changes must be an array");
    }
    if (changes.length === 0) {
      return;
    }

    // Validate all changes upfront before touching the database.
    // Later entries for the same canonical key supersede earlier ones after validation.
    const collapsed = new Map<string, ParsedChange>();

    for (let i = 0; i < changes.length; i++) {
      const change = changes[i];
      if (typeof change !== "object" || change === null) {
        throw new Error(`changes[${i}] must be an object`);
      }
      if (typeof change.key !== "string") {
        throw new Error(`changes[${i}].key must be a string`);
      }
      if (change.value !== null && typeof change.value !== "string") {
        throw new Error(`changes[${i}].value must be a string or null`);
      }

      const decodedKey = decodeKey(change.key);
      const table = this.schema.tablesByName.get(decodedKey.tableName);
      if (!table) {
        throw new Error(`Table "${decodedKey.tableName}" is not in the SQLiteAdapter allowlist`);
      }
      if (decodedKey.keyValues.length !== table.keys.length) {
        throw new Error(
          `Key arity mismatch for table "${table.name}": expected ${table.keys.length}, got ${decodedKey.keyValues.length}`,
        );
      }

      let rowValues: SQLiteValue[] | null = null;
      if (change.value !== null) {
        const decodedRow = decodeRow(change.value);
        if (decodedRow.tableName !== table.name) {
          throw new Error(
            `Row table "${decodedRow.tableName}" does not match key table "${table.name}"`,
          );
        }
        if (!columnsMatchExact(decodedRow.columns, table.sortedColumns)) {
          throw new Error(
            `Row columns for table "${table.name}" do not exactly match allowlisted columns`,
          );
        }
        for (let k = 0; k < table.keyColumnIndexes.length; k++) {
          const rowKeyEnc = decodedRow.encodedValues[table.keyColumnIndexes[k]];
          if (!encodedValuesEqual(decodedKey.encodedKeys[k], rowKeyEnc)) {
            throw new Error(
              `Key column "${table.keys[k]}" in value does not match change.key for table "${table.name}"`,
            );
          }
        }
        rowValues = decodedRow.values;
      }

      collapsed.set(change.key, {
        canonicalKey: change.key,
        table,
        keyValues: decodedKey.keyValues,
        rowValues,
      });
    }

    const runTx = this.db.transaction(() => {
      this.db.run("PRAGMA defer_foreign_keys = ON");

      const updatesByTable = new Map<string, ParsedChange[]>();
      const deletesByTable = new Map<string, ParsedChange[]>();
      const insertsByTable = new Map<string, ParsedChange[]>();

      for (const parsed of collapsed.values()) {
        const tName = parsed.table.name;
        if (parsed.rowValues === null) {
          let list = deletesByTable.get(tName);
          if (!list) {
            list = [];
            deletesByTable.set(tName, list);
          }
          list.push(parsed);
          continue;
        }

        const stmts = this.stmts.get(tName)!;
        const countRows = stmts.countByKey.values(...buildWhereParams(parsed.keyValues)) as [
          bigint | number,
        ][];
        const count = BigInt(countRows[0][0]);
        if (count > 1n) {
          throw new Error(
            `Ambiguous natural key in table "${tName}" matched ${count.toString()} rows`,
          );
        }

        const targetMap = count === 1n ? updatesByTable : insertsByTable;
        let list = targetMap.get(tName);
        if (!list) {
          list = [];
          targetMap.set(tName, list);
        }
        list.push(parsed);
      }

      const sortChanges = (list: ParsedChange[]) =>
        list.sort((a, b) => compareCodeUnits(a.canonicalKey, b.canonicalKey));

      const deferredUpdates: ParsedChange[] = [];

      // Phase 1: UPDATE existing rows in parent-first FK order.
      // Running updates before deletes preserves child rows (and their unselected local columns)
      // when a batch reparents a child to a newly inserted parent while deleting the old parent
      // under ON DELETE CASCADE / SET NULL / SET DEFAULT.
      for (const table of this.schema.parentFirstOrder) {
        const updates = updatesByTable.get(table.name);
        if (!updates || updates.length === 0) continue;
        const stmts = this.stmts.get(table.name)!;
        if (!stmts.update) continue; // All selected columns are key columns; row already matches.

        sortChanges(updates);
        const canDeferUnique =
          updates.length > 1 || (deletesByTable.get(table.name)?.length ?? 0) > 0;

        for (const item of updates) {
          const nonKeyVals = table.nonKeyColumnIndexes.map((idx) => item.rowValues![idx]);
          const params = [...buildValueParams(nonKeyVals), ...buildWhereParams(item.keyValues)];
          try {
            const res = stmts.update.run(...params);
            if (res.changes !== 1) {
              throw new Error(
                `Expected UPDATE to affect 1 row in table "${table.name}", affected ${res.changes}`,
              );
            }
          } catch (err) {
            if (canDeferUnique && isUniqueConstraintError(err)) {
              deferredUpdates.push(item);
            } else {
              throw err;
            }
          }
        }
      }

      // Phase 2: DELETE removed rows in child-first reverse FK order.
      for (const table of this.schema.childFirstOrder) {
        const deletes = deletesByTable.get(table.name);
        if (!deletes || deletes.length === 0) continue;
        const stmts = this.stmts.get(table.name)!;

        sortChanges(deletes);
        for (const item of deletes) {
          const res = stmts.deleteByKey.run(...buildWhereParams(item.keyValues));
          if (res.changes > 1) {
            throw new Error(
              `Ambiguous DELETE in table "${table.name}" matched ${res.changes} rows`,
            );
          }
        }
      }

      // Phase 2b: Retry updates that collided on a UNIQUE constraint with a row
      // deleted in Phase 2 or reassigned by another update in the same batch.
      let pendingUpdates = deferredUpdates;
      while (pendingUpdates.length > 0) {
        const nextPending: ParsedChange[] = [];
        let lastUniqueErr: unknown = null;

        for (const item of pendingUpdates) {
          const table = item.table;
          const stmts = this.stmts.get(table.name)!;
          const nonKeyVals = table.nonKeyColumnIndexes.map((idx) => item.rowValues![idx]);
          const params = [...buildValueParams(nonKeyVals), ...buildWhereParams(item.keyValues)];
          try {
            const res = stmts.update!.run(...params);
            if (res.changes !== 1) {
              throw new Error(
                `Expected deferred UPDATE to affect 1 row in table "${table.name}", affected ${res.changes}`,
              );
            }
          } catch (err) {
            if (isUniqueConstraintError(err)) {
              lastUniqueErr = err;
              nextPending.push(item);
            } else {
              throw err;
            }
          }
        }

        if (nextPending.length === pendingUpdates.length) {
          throw lastUniqueErr;
        }
        pendingUpdates = nextPending;
      }

      // Phase 3: INSERT new rows in parent-first FK order.
      for (const table of this.schema.parentFirstOrder) {
        const inserts = insertsByTable.get(table.name);
        if (!inserts || inserts.length === 0) continue;
        const stmts = this.stmts.get(table.name)!;

        sortChanges(inserts);
        for (const item of inserts) {
          stmts.insert.run(...buildValueParams(item.rowValues!));
        }
      }
    });

    runTx.immediate();
  }

  merge(base: string, left: string, right: string): string | null {
    this.assertOpen();
    if (typeof base !== "string" || typeof left !== "string" || typeof right !== "string") {
      return null;
    }

    const parseValidated = (raw: string): { table: ValidatedTable; row: DecodedRow } | null => {
      let row: DecodedRow;
      try {
        row = decodeRow(raw);
      } catch {
        return null;
      }
      const table = this.schema.tablesByName.get(row.tableName);
      if (!table) return null;
      if (!columnsMatchExact(row.columns, table.sortedColumns)) return null;
      return { table, row };
    };

    const parsedLeft = parseValidated(left);
    const parsedRight = parseValidated(right);
    if (!parsedLeft || !parsedRight) return null;
    if (parsedLeft.table.name !== parsedRight.table.name) return null;

    const table = parsedLeft.table;

    // Convergent concurrent insert with empty base: conflict-free iff left and right are identical.
    if (base === "") {
      for (let i = 0; i < table.sortedColumns.length; i++) {
        if (!encodedValuesEqual(parsedLeft.row.encodedValues[i], parsedRight.row.encodedValues[i])) {
          return null;
        }
      }
      return encodeRowFromEncoded(table.name, table.sortedColumns, parsedLeft.row.encodedValues);
    }

    const parsedBase = parseValidated(base);
    if (!parsedBase || parsedBase.table.name !== table.name) return null;

    // Key columns must match across base, left, and right.
    for (const keyIdx of table.keyColumnIndexes) {
      const bVal = parsedBase.row.encodedValues[keyIdx];
      const lVal = parsedLeft.row.encodedValues[keyIdx];
      const rVal = parsedRight.row.encodedValues[keyIdx];
      if (!encodedValuesEqual(bVal, lVal) || !encodedValuesEqual(bVal, rVal)) {
        return null;
      }
    }

    const merged: EncodedValue[] = new Array(table.sortedColumns.length);
    for (let i = 0; i < table.sortedColumns.length; i++) {
      const bVal = parsedBase.row.encodedValues[i];
      const lVal = parsedLeft.row.encodedValues[i];
      const rVal = parsedRight.row.encodedValues[i];

      if (encodedValuesEqual(lVal, rVal)) {
        merged[i] = lVal;
      } else if (encodedValuesEqual(lVal, bVal)) {
        merged[i] = rVal;
      } else if (encodedValuesEqual(rVal, bVal)) {
        merged[i] = lVal;
      } else {
        return null;
      }
    }

    return encodeRowFromEncoded(table.name, table.sortedColumns, merged);
  }

  close(): void {
    if (this.closed) return;
    this.closeQuietly();
  }
}

export type { Adapter, Change, Table } from "../../sdk/types.ts";
