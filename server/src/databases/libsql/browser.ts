import {
  IBrowserConnection,
  IBrowserObject,
  IBrowserPreview,
  IBrowserPreviewRequest,
} from "../types";
import { connectToLibsql } from "./connection";
import { listUserTables, quoteIdentifier, rowToRecord } from "./helper";

export const listBrowserObjects = async (
  connection: IBrowserConnection,
): Promise<IBrowserObject[]> => {
  const client = await connectToLibsql(connection.sourceUri);

  try {
    const tables = await listUserTables(client);
    // schema is left unset: the client labels any non-"public" schema, and libSQL has only "main".
    return tables.map((name) => ({
      database: "main",
      name,
      type: "table",
    }));
  } finally {
    client.close();
  }
};

export const previewBrowserObject = async (
  connection: IBrowserConnection,
  request: IBrowserPreviewRequest,
): Promise<IBrowserPreview> => {
  const client = await connectToLibsql(connection.sourceUri);
  const startedAt = Date.now();

  try {
    const result = await client.execute({
      sql: `SELECT * FROM ${quoteIdentifier(request.objectName)} LIMIT ? OFFSET ?`,
      args: [request.limit, request.offset],
    });

    return {
      rows: result.rows.map((row) => rowToRecord(row, result.columns)),
      columns: result.columns,
      limit: request.limit,
      offset: request.offset,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    client.close();
  }
};
