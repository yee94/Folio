import type { Database } from "bun:sqlite";
import type { Table } from "../../sdk/types.ts";
import { compareCodeUnits } from "./codec.ts";

export interface ValidatedTable {
  name: string;
  /** Key columns in caller-specified natural key tuple order. */
  keys: readonly string[];
  /** Selected columns in canonical code-unit sorted order. */
  sortedColumns: readonly string[];
  /** Index of each key in `sortedColumns`, parallel to `keys`. */
  keyColumnIndexes: readonly number[];
  /** Non-key selected columns in canonical sorted order. */
  nonKeyColumns: readonly string[];
  /** Index of each non-key column in `sortedColumns`, parallel to `nonKeyColumns`. */
  nonKeyColumnIndexes: readonly number[];
}

export interface ValidatedSchema {
  tablesByName: ReadonlyMap<string, ValidatedTable>;
  /** Tables in canonical name order (used for deterministic scan). */
  scanOrder: readonly ValidatedTable[];
  /** Tables in parent-before-child FK order (used for UPDATE and INSERT). */
  parentFirstOrder: readonly ValidatedTable[];
  /** Tables in child-before-parent FK order (used for DELETE). */
  childFirstOrder: readonly ValidatedTable[];
}

export function quoteIdent(identifier: string): string {
  if (identifier.length === 0 || identifier.includes("\0")) {
    throw new Error("Invalid SQLite identifier");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function asciiLower(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : s[i];
  }
  return out;
}

function assertIdentifier(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (value.includes("\0")) {
    throw new Error(`${label} must not contain NUL bytes`);
  }
  return value;
}

interface TableXInfoRow {
  name: string;
  hidden: bigint | number;
}

interface ForeignKeyRow {
  table: string;
}

export function validateAndInspectTables(db: Database, tables: Table[]): ValidatedSchema {
  if (!Array.isArray(tables)) {
    throw new Error("tables must be an array");
  }

  const tablesByName = new Map<string, ValidatedTable>();
  const lowerToCanonical = new Map<string, string>();
  const findTableStmt = db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
  );

  try {
    for (let i = 0; i < tables.length; i++) {
      const rawTable = tables[i];
      if (typeof rawTable !== "object" || rawTable === null) {
        throw new Error(`tables[${i}] must be an object`);
      }

      const tableName = assertIdentifier(rawTable.name, `tables[${i}].name`);
      const lowerName = asciiLower(tableName);
      if (lowerName.startsWith("sqlite_")) {
        throw new Error(`SQLite internal table is not allowed: "${tableName}"`);
      }
      if (lowerToCanonical.has(lowerName)) {
        throw new Error(`Duplicate table in allowlist: "${tableName}"`);
      }

      const catalogRow = findTableStmt.get(tableName);
      if (!catalogRow || catalogRow.name !== tableName) {
        throw new Error(`Table does not exist in database: "${tableName}"`);
      }

      if (!Array.isArray(rawTable.keys) || rawTable.keys.length === 0) {
        throw new Error(`Table "${tableName}" must declare at least one key column`);
      }
      if (!Array.isArray(rawTable.columns) || rawTable.columns.length === 0) {
        throw new Error(`Table "${tableName}" must declare at least one column`);
      }

      const keys: string[] = [];
      const keySet = new Set<string>();
      for (let k = 0; k < rawTable.keys.length; k++) {
        const col = assertIdentifier(rawTable.keys[k], `tables[${i}].keys[${k}]`);
        if (keySet.has(col)) {
          throw new Error(`Duplicate key column "${col}" in table "${tableName}"`);
        }
        keySet.add(col);
        keys.push(col);
      }

      const columns: string[] = [];
      const colSet = new Set<string>();
      for (let c = 0; c < rawTable.columns.length; c++) {
        const col = assertIdentifier(rawTable.columns[c], `tables[${i}].columns[${c}]`);
        if (colSet.has(col)) {
          throw new Error(`Duplicate column "${col}" in table "${tableName}"`);
        }
        colSet.add(col);
        columns.push(col);
      }

      for (const keyCol of keys) {
        if (!colSet.has(keyCol)) {
          throw new Error(`Key column "${keyCol}" must be included in columns for table "${tableName}"`);
        }
      }

      const xinfoStmt = db.query<TableXInfoRow, []>(`PRAGMA table_xinfo(${quoteIdent(tableName)})`);
      let xinfoRows: TableXInfoRow[];
      try {
        xinfoRows = xinfoStmt.all();
      } finally {
        xinfoStmt.finalize();
      }

      const schemaCols = new Map<string, bigint>();
      for (const info of xinfoRows) {
        schemaCols.set(info.name, typeof info.hidden === "bigint" ? info.hidden : BigInt(info.hidden));
      }

      for (const col of columns) {
        const hidden = schemaCols.get(col);
        if (hidden === undefined) {
          throw new Error(`Column "${col}" does not exist in table "${tableName}"`);
        }
        if (hidden !== 0n) {
          throw new Error(`Generated or hidden column "${col}" in table "${tableName}" is not writable`);
        }
      }

      const sortedColumns = [...columns].sort(compareCodeUnits);
      const colIndexMap = new Map<string, number>();
      for (let idx = 0; idx < sortedColumns.length; idx++) {
        colIndexMap.set(sortedColumns[idx], idx);
      }

      const keyColumnIndexes = keys.map((k) => colIndexMap.get(k)!);
      const nonKeyColumns: string[] = [];
      const nonKeyColumnIndexes: number[] = [];
      for (let idx = 0; idx < sortedColumns.length; idx++) {
        const col = sortedColumns[idx];
        if (!keySet.has(col)) {
          nonKeyColumns.push(col);
          nonKeyColumnIndexes.push(idx);
        }
      }

      lowerToCanonical.set(lowerName, tableName);
      tablesByName.set(tableName, {
        name: tableName,
        keys,
        sortedColumns,
        keyColumnIndexes,
        nonKeyColumns,
        nonKeyColumnIndexes,
      });
    }
  } finally {
    findTableStmt.finalize();
  }

  const scanOrder = [...tablesByName.values()].sort((a, b) => compareCodeUnits(a.name, b.name));

  // Build FK dependency graph among allowlisted tables: parent -> child
  const childrenByParent = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const t of scanOrder) {
    childrenByParent.set(t.name, new Set());
    inDegree.set(t.name, 0);
  }

  for (const child of scanOrder) {
    const fkStmt = db.query<ForeignKeyRow, []>(`PRAGMA foreign_key_list(${quoteIdent(child.name)})`);
    let fkRows: ForeignKeyRow[];
    try {
      fkRows = fkStmt.all();
    } finally {
      fkStmt.finalize();
    }

    const seenParents = new Set<string>();
    for (const fk of fkRows) {
      if (typeof fk.table !== "string") continue;
      const parentName = lowerToCanonical.get(asciiLower(fk.table));
      if (!parentName || parentName === child.name || seenParents.has(parentName)) {
        continue;
      }
      seenParents.add(parentName);
      childrenByParent.get(parentName)!.add(child.name);
      inDegree.set(child.name, (inDegree.get(child.name) ?? 0) + 1);
    }
  }

  // Deterministic Kahn's topological sort (parents before children)
  const ready: string[] = [];
  for (const t of scanOrder) {
    if ((inDegree.get(t.name) ?? 0) === 0) {
      ready.push(t.name);
    }
  }
  ready.sort(compareCodeUnits);

  const parentFirstNames: string[] = [];
  const visited = new Set<string>();

  while (ready.length > 0) {
    const current = ready.shift()!;
    visited.add(current);
    parentFirstNames.push(current);

    const children = [...(childrenByParent.get(current) ?? [])].sort(compareCodeUnits);
    for (const childName of children) {
      const nextDeg = (inDegree.get(childName) ?? 0) - 1;
      inDegree.set(childName, nextDeg);
      if (nextDeg === 0) {
        ready.push(childName);
      }
    }
    ready.sort(compareCodeUnits);
  }

  // Append any remaining tables involved in mutual FK cycles in deterministic order
  if (parentFirstNames.length < scanOrder.length) {
    for (const t of scanOrder) {
      if (!visited.has(t.name)) {
        parentFirstNames.push(t.name);
      }
    }
  }

  const parentFirstOrder = parentFirstNames.map((name) => tablesByName.get(name)!);
  const childFirstOrder = [...parentFirstOrder].reverse();

  return {
    tablesByName,
    scanOrder,
    parentFirstOrder,
    childFirstOrder,
  };
}
