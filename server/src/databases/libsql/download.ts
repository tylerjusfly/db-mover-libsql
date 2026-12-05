import archiver from "archiver";
import { Readable } from "stream";
import type { Client } from "@libsql/client" with { "resolution-mode": "import" };
import { connectToLibsql } from "./connection";
import { listSchemaEntries, listUserTables, quoteIdentifier, rowToRecord } from "./helper";

const PAGE_SIZE = 1000;

// The hrana protocol has no server-side cursor, so a table is read page by page
// and streamed out as one JSON array without holding it in memory.
const streamTable = (client: Client, tableName: string): Readable =>
  Readable.from(
    (async function* () {
      yield "[\n";
      let isFirst = true;
      let offset = 0;
      while (true) {
        const result = await client.execute({
          sql: `SELECT * FROM ${quoteIdentifier(tableName)} LIMIT ? OFFSET ?`,
          args: [PAGE_SIZE, offset],
        });
        for (const row of result.rows) {
          if (!isFirst) yield ",\n";
          yield JSON.stringify(rowToRecord(row, result.columns));
          isFirst = false;
        }
        if (result.rows.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
      }
      yield "\n]";
    })(),
  );

export const runDownload = async (
  sourceUri: string,
  archive: archiver.Archiver,
  selectedObjects?: string[],
) => {
  let client: Client | null = null;

  try {
    client = await connectToLibsql(sourceUri);

    let tablesList = await listUserTables(client);
    const isSelective = Boolean(selectedObjects && selectedObjects.length > 0);

    if (selectedObjects && isSelective) {
      const selectedSet = new Set(selectedObjects);
      tablesList = tablesList.filter((t) => selectedSet.has(t));
      if (tablesList.length === 0) {
        throw new Error(
          "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source."
        );
      }
    }

    if (tablesList.length === 0) {
      archive.append(Buffer.from(JSON.stringify({ tables: [] }, null, 2)), {
        name: "_manifest.json",
      });
    }

    // The schema rides along so the backup can be restored with the sqlite3 shell;
    // JSON alone would lose column types, keys, indexes and triggers.
    const tableSet = new Set(tablesList);
    const schemaSQL = (await listSchemaEntries(client))
      .filter((entry) =>
        entry.type === "view" ? !isSelective : tableSet.has(entry.tableName),
      )
      .map((entry) => `${entry.sql};`)
      .join("\n\n");
    if (schemaSQL) {
      archive.append(Buffer.from(`${schemaSQL}\n`), { name: "_schema.sql" });
    }

    for (const tableName of tablesList) {
      archive.append(streamTable(client, tableName), {
        name: `${tableName}.json`,
      });
    }

    await archive.finalize();
  } catch (e) {
    console.error("Download error:", e);
    // Don't destroy archive here - let the adapter handle it
    throw e;
  } finally {
    client?.close();
  }
};
