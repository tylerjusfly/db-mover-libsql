import type { Client, Row, Value } from "@libsql/client" with { "resolution-mode": "import" };

const INTERNAL_TABLE_PREFIXES = ["sqlite_", "libsql_", "_litestream_"];

export interface ISchemaEntry {
  type: string;
  name: string;
  tableName: string;
  sql: string;
}

export const quoteIdentifier = (name: string): string => {
  return `"${name.replace(/"/g, '""')}"`;
};

const isUserTable = (name: string): boolean =>
  !INTERNAL_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix));

export const listUserTables = async (client: Client): Promise<string[]> => {
  let names: string[];
  try {
    // table_list reports FTS shadow tables and virtual tables under their own types, so
    // filtering on "table" leaves only tables that can be recreated from their DDL.
    const result = await client.execute("PRAGMA table_list");
    names = result.rows
      .filter((row) => row.schema === "main" && row.type === "table")
      .map((row) => String(row.name));
  } catch {
    // PRAGMA table_list needs SQLite 3.37; older servers fall back to the schema table.
    const result = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'",
    );
    names = result.rows.map((row) => String(row.name));
  }
  return names.filter(isUserTable).sort();
};

// Generated columns (hidden 2 and 3) cannot be inserted into, so copies select only
// ordinary columns and let the target recompute the rest.
export const getCopyableColumns = async (client: Client, tableName: string): Promise<string[]> => {
  const result = await client.execute({
    sql: "SELECT name, hidden FROM pragma_table_xinfo(?)",
    args: [tableName],
  });
  return result.rows
    .filter((row) => Number(row.hidden) === 0)
    .map((row) => String(row.name));
};

export const listSchemaEntries = async (client: Client): Promise<ISchemaEntry[]> => {
  const result = await client.execute(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid",
  );
  return result.rows.map((row) => ({
    type: String(row.type),
    name: String(row.name),
    tableName: String(row.tbl_name),
    sql: String(row.sql),
  }));
};

// JSON has no bigint or binary type: exact integers stay numbers when they fit, and
// blobs are written as base64 so a download can be decoded back to the original bytes.
export const toJsonValue = (value: Value): unknown => {
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value).toString("base64");
  }
  return value;
};

export const rowToRecord = (row: Row, columns: string[]): Record<string, unknown> => {
  const record: Record<string, unknown> = {};
  columns.forEach((column, index) => {
    record[column] = toJsonValue(row[index]);
  });
  return record;
};
