export type SQLiteValue = null | bigint | number | string | Uint8Array;

export type SQLiteStorageClass = "null" | "integer" | "real" | "text" | "blob";

export type EncodedValue =
  | null
  | ["i", string]
  | ["r", string]
  | ["t", string]
  | ["b", string];

export interface DecodedKey {
  tableName: string;
  keyValues: SQLiteValue[];
  encodedKeys: EncodedValue[];
}

export interface DecodedRow {
  tableName: string;
  columns: string[];
  encodedValues: EncodedValue[];
  values: SQLiteValue[];
}

const FORMAT_VERSION = 1;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;
const CANONICAL_INT_RE = /^(?:0|-?[1-9][0-9]*)$/;
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sqliteTypeOf(val: SQLiteValue): SQLiteStorageClass {
  if (val === null) return "null";
  if (typeof val === "bigint") return "integer";
  if (typeof val === "number") return "real";
  if (typeof val === "string") return "text";
  if (val instanceof Uint8Array) return "blob";
  throw new Error(`Unsupported SQLite value type: ${typeof val}`);
}

export function bindValueParams(val: SQLiteValue): [number, number | null, SQLiteValue] {
  if (typeof val === "number") {
    return [1, val, null];
  }
  return [0, null, val];
}

export function encodeSQLiteValue(val: unknown): EncodedValue {
  if (val === null) {
    return null;
  }
  if (typeof val === "bigint") {
    if (val < INT64_MIN || val > INT64_MAX) {
      throw new Error(`SQLite integer out of 64-bit signed range: ${val.toString()}`);
    }
    return ["i", val.toString()];
  }
  if (typeof val === "number") {
    if (Number.isNaN(val)) {
      throw new Error("SQLite REAL does not support NaN");
    }
    const normalized = Object.is(val, -0) ? 0 : val;
    return ["r", String(normalized)];
  }
  if (typeof val === "string") {
    return ["t", val];
  }
  if (val instanceof Uint8Array) {
    const b64 = Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString("base64");
    return ["b", b64];
  }
  throw new Error(`Unsupported SQLite runtime value: ${typeof val}`);
}

export function decodeSQLiteValue(raw: unknown): { encoded: EncodedValue; value: SQLiteValue } {
  if (raw === null) {
    return { encoded: null, value: null };
  }
  if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== "string" || typeof raw[1] !== "string") {
    throw new Error("Malformed encoded SQLite value");
  }
  const [tag, payload] = raw;
  switch (tag) {
    case "i": {
      if (!CANONICAL_INT_RE.test(payload)) {
        throw new Error(`Non-canonical encoded integer: ${payload}`);
      }
      const n = BigInt(payload);
      if (n < INT64_MIN || n > INT64_MAX) {
        throw new Error(`Encoded integer out of int64 range: ${payload}`);
      }
      return { encoded: ["i", payload], value: n };
    }
    case "r": {
      if (payload === "-0" || payload === "NaN") {
        throw new Error(`Invalid encoded real: ${payload}`);
      }
      const n = Number(payload);
      if (Number.isNaN(n) || String(n) !== payload) {
        throw new Error(`Non-canonical encoded real: ${payload}`);
      }
      return { encoded: ["r", payload], value: n };
    }
    case "t": {
      return { encoded: ["t", payload], value: payload };
    }
    case "b": {
      if (!CANONICAL_BASE64_RE.test(payload)) {
        throw new Error("Non-canonical encoded blob base64");
      }
      const buf = Buffer.from(payload, "base64");
      // Verify exact canonical roundtrip (rejects non-zero trailing padding bits)
      if (buf.toString("base64") !== payload) {
        throw new Error("Non-canonical encoded blob base64 padding bits");
      }
      const bytes = new Uint8Array(buf.byteLength);
      bytes.set(buf);
      return { encoded: ["b", payload], value: bytes };
    }
    default:
      throw new Error(`Unknown encoded SQLite value tag: ${tag}`);
  }
}

export function encodedValuesEqual(a: EncodedValue, b: EncodedValue): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a[0] === b[0] && a[1] === b[1];
}

export function encodeKey(tableName: string, keyValues: readonly SQLiteValue[]): string {
  const encodedKeys = keyValues.map((v) => encodeSQLiteValue(v));
  return JSON.stringify([FORMAT_VERSION, tableName, encodedKeys]);
}

export function decodeKey(raw: string): DecodedKey {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("Encoded key must be a non-empty string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Malformed JSON in encoded key");
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) {
    throw new Error("Encoded key must be a 3-element tuple");
  }
  const [version, tableName, rawKeys] = parsed;
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported encoded key version: ${String(version)}`);
  }
  if (typeof tableName !== "string" || tableName.length === 0) {
    throw new Error("Encoded key table name must be a non-empty string");
  }
  if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
    throw new Error("Encoded key values must be a non-empty array");
  }

  const encodedKeys: EncodedValue[] = new Array(rawKeys.length);
  const keyValues: SQLiteValue[] = new Array(rawKeys.length);
  for (let i = 0; i < rawKeys.length; i++) {
    const decoded = decodeSQLiteValue(rawKeys[i]);
    encodedKeys[i] = decoded.encoded;
    keyValues[i] = decoded.value;
  }

  const canonical = JSON.stringify([FORMAT_VERSION, tableName, encodedKeys]);
  if (canonical !== raw) {
    throw new Error("Encoded key is not in canonical form");
  }

  return { tableName, keyValues, encodedKeys };
}

export function encodeRow(
  tableName: string,
  sortedColumns: readonly string[],
  columnValues: readonly SQLiteValue[],
): string {
  const entries: Array<[string, EncodedValue]> = new Array(sortedColumns.length);
  for (let i = 0; i < sortedColumns.length; i++) {
    entries[i] = [sortedColumns[i], encodeSQLiteValue(columnValues[i])];
  }
  return JSON.stringify([FORMAT_VERSION, tableName, entries]);
}

export function encodeRowFromEncoded(
  tableName: string,
  sortedColumns: readonly string[],
  encodedValues: readonly EncodedValue[],
): string {
  const entries: Array<[string, EncodedValue]> = new Array(sortedColumns.length);
  for (let i = 0; i < sortedColumns.length; i++) {
    entries[i] = [sortedColumns[i], encodedValues[i]];
  }
  return JSON.stringify([FORMAT_VERSION, tableName, entries]);
}

export function decodeRow(raw: string): DecodedRow {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("Encoded row must be a non-empty string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Malformed JSON in encoded row");
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) {
    throw new Error("Encoded row must be a 3-element tuple");
  }
  const [version, tableName, rawEntries] = parsed;
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported encoded row version: ${String(version)}`);
  }
  if (typeof tableName !== "string" || tableName.length === 0) {
    throw new Error("Encoded row table name must be a non-empty string");
  }
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    throw new Error("Encoded row entries must be a non-empty array");
  }

  const columns: string[] = new Array(rawEntries.length);
  const encodedValues: EncodedValue[] = new Array(rawEntries.length);
  const values: SQLiteValue[] = new Array(rawEntries.length);
  const canonicalEntries: Array<[string, EncodedValue]> = new Array(rawEntries.length);

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || entry[0].length === 0) {
      throw new Error("Malformed column entry in encoded row");
    }
    const colName = entry[0];
    if (i > 0 && compareCodeUnits(columns[i - 1], colName) >= 0) {
      throw new Error("Encoded row columns must be strictly sorted and unique");
    }
    const decoded = decodeSQLiteValue(entry[1]);
    columns[i] = colName;
    encodedValues[i] = decoded.encoded;
    values[i] = decoded.value;
    canonicalEntries[i] = [colName, decoded.encoded];
  }

  const canonical = JSON.stringify([FORMAT_VERSION, tableName, canonicalEntries]);
  if (canonical !== raw) {
    throw new Error("Encoded row is not in canonical form");
  }

  return { tableName, columns, encodedValues, values };
}
