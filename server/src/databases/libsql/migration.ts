import type { Client, InStatement } from "@libsql/client" with { "resolution-mode": "import" };
import { addLog, updateJob } from "../../lib/jobManager";
import { connectToLibsql } from "./connection";
import {
  getCopyableColumns,
  listSchemaEntries,
  listUserTables,
  quoteIdentifier,
} from "./helper";

const BATCH_SIZE = 500;

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// Turso databases are created through its CLI or dashboard, so unlike the MySQL path
// there is no way to create a missing target here, only to explain what to do.
const connect = async (uri: string, label: "source" | "target"): Promise<Client> => {
  const client = await connectToLibsql(uri);
  try {
    await client.execute("SELECT 1");
    return client;
  } catch (error) {
    client.close();
    const hint =
      label === "target"
        ? " Make sure the target database already exists (e.g. `turso db create`) and the auth token can write to it."
        : "";
    throw new Error(`Could not connect to ${label} database: ${getErrorMessage(error)}.${hint}`);
  }
};

const logUnresolvableForeignKeys = async (
  jobId: string,
  source: Client,
  tableName: string,
  migratedTables: Set<string>,
) => {
  const result = await source.execute({
    sql: 'SELECT DISTINCT "table" FROM pragma_foreign_key_list(?)',
    args: [tableName],
  });
  for (const row of result.rows) {
    const referencedTable = String(row.table);
    if (!migratedTables.has(referencedTable)) {
      addLog(
        jobId,
        `Notice: ${tableName} references ${referencedTable}, which was not copied. Writes to ${tableName} will fail on the target while foreign keys are enforced.`,
      );
    }
  }
};

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[],
) => {
  let source: Client | null = null;
  let target: Client | null = null;

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Starting libSQL migration...");

    addLog(jobId, "Connecting to source database...");
    source = await connect(sourceUri, "source");
    addLog(jobId, "Connected to source.");

    addLog(jobId, "Connecting to target database...");
    target = await connect(targetUri, "target");
    addLog(jobId, "Connected to target.");

    const allTables = await listUserTables(source);
    let tablesList = allTables;

    if (selectedObjects && selectedObjects.length > 0) {
      const selectedSet = new Set(selectedObjects);
      tablesList = allTables.filter((t) => selectedSet.has(t));
      addLog(
        jobId,
        `Selective migration enabled (${tablesList.length} of ${allTables.length} tables selected)`,
      );
    }

    if (tablesList.length === 0) {
      // An explicit selection that matches nothing means the selection is stale, and
      // completing here would report success for a migration that moved no data.
      if (selectedObjects && selectedObjects.length > 0) {
        throw new Error(
          "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source.",
        );
      }
      addLog(jobId, "No tables found in source database.");
      updateJob(jobId, { status: "completed", progress: 100 });
      return;
    }

    addLog(jobId, `Found ${tablesList.length} tables to migrate: ${tablesList.join(", ")}`);

    const schemaEntries = await listSchemaEntries(source);
    const createTableSQL = new Map(
      schemaEntries.filter((entry) => entry.type === "table").map((entry) => [entry.name, entry.sql]),
    );
    const migratedTableSet = new Set(tablesList);

    let totalRowsCopied = 0;
    const totalTables = tablesList.length;
    let tablesProcessed = 0;

    for (const tableName of tablesList) {
      addLog(jobId, `Processing table: ${tableName}`);

      try {
        const createSQL = createTableSQL.get(tableName);
        if (!createSQL) {
          throw new Error("table definition not found in sqlite_master");
        }

        const quotedTable = quoteIdentifier(tableName);
        // migrate() runs with foreign_keys off, so tables can be dropped, created and
        // filled in any order without tripping references between them.
        await target.migrate([`DROP TABLE IF EXISTS ${quotedTable}`, createSQL]);
        addLog(jobId, `Created table structure: ${tableName}`);

        await logUnresolvableForeignKeys(jobId, source, tableName, migratedTableSet);

        const columnNames = await getCopyableColumns(source, tableName);
        const columnList = columnNames.map(quoteIdentifier).join(", ");
        const insertSQL = `INSERT INTO ${quotedTable} (${columnList}) VALUES (${columnNames.map(() => "?").join(", ")})`;

        let offset = 0;
        let batchRows = 0;

        while (true) {
          const result = await source.execute({
            sql: `SELECT ${columnList} FROM ${quotedTable} LIMIT ? OFFSET ?`,
            args: [BATCH_SIZE, offset],
          });

          if (result.rows.length === 0) break;

          const statements: InStatement[] = result.rows.map((row) => ({
            sql: insertSQL,
            args: columnNames.map((_, index) => row[index]),
          }));
          await target.migrate(statements);

          batchRows += result.rows.length;
          totalRowsCopied += result.rows.length;
          offset += BATCH_SIZE;

          updateJob(jobId, {
            stats: {
              tables: tablesProcessed,
              documents: totalRowsCopied,
            },
          });

          if (result.rows.length < BATCH_SIZE) break;
        }

        addLog(jobId, `Copied ${batchRows} rows from table: ${tableName}`);

        tablesProcessed++;
        updateJob(jobId, {
          progress: (tablesProcessed / totalTables) * 100,
          stats: {
            tables: tablesProcessed,
            documents: totalRowsCopied,
          },
        });

        addLog(jobId, `Finished table: ${tableName}`);
      } catch (error: unknown) {
        addLog(jobId, `Error processing table ${tableName}: ${getErrorMessage(error)}`);
        // Continue with next table
      }
    }

    // Indexes and triggers go in after the data so rows are not re-indexed per insert
    // and triggers do not fire for copied rows. Dropping a table above removed its old ones.
    const dependentEntries = schemaEntries.filter(
      (entry) =>
        (entry.type === "index" || entry.type === "trigger") &&
        migratedTableSet.has(entry.tableName),
    );
    for (const entry of dependentEntries) {
      try {
        await target.migrate([entry.sql]);
        addLog(jobId, `Created ${entry.type}: ${entry.name}`);
      } catch (error: unknown) {
        addLog(jobId, `Error creating ${entry.type} ${entry.name}: ${getErrorMessage(error)}`);
      }
    }

    // A view can read from any table, so it is only safe to recreate when everything was copied.
    const views = schemaEntries.filter((entry) => entry.type === "view");
    if (views.length > 0 && selectedObjects && selectedObjects.length > 0) {
      addLog(jobId, `Notice: Skipping ${views.length} view(s) because only some tables were selected.`);
    } else {
      for (const view of views) {
        try {
          await target.migrate([`DROP VIEW IF EXISTS ${quoteIdentifier(view.name)}`, view.sql]);
          addLog(jobId, `Created view: ${view.name}`);
        } catch (error: unknown) {
          addLog(jobId, `Error creating view ${view.name}: ${getErrorMessage(error)}`);
        }
      }
    }

    addLog(jobId, "Migration completed successfully!");
    updateJob(jobId, { status: "completed", progress: 100 });
  } catch (error: unknown) {
    const errorMessage = getErrorMessage(error);
    console.error("Migration failed:", error);
    addLog(jobId, `Error: ${errorMessage}`);
    updateJob(jobId, { status: "failed", error: errorMessage });
  } finally {
    source?.close();
    target?.close();
  }
};
