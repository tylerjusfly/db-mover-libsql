import type { Client } from "@libsql/client" with { "resolution-mode": "import" };

// The client also opens file: and :memory: URLs, which would read SQLite files on this
// server. Only network URLs are accepted; the auth token travels as ?authToken=.
const REMOTE_PROTOCOLS = new Set(["libsql:", "https:", "http:", "wss:", "ws:"]);

const assertRemoteUri = (uri: string): void => {
  let protocol: string;
  try {
    protocol = new URL(uri).protocol.toLowerCase();
  } catch {
    throw new Error("Invalid libSQL connection string");
  }
  if (!REMOTE_PROTOCOLS.has(protocol)) {
    throw new Error("Only remote libSQL URLs (libsql://, https://, wss://) are supported");
  }
};

// bigint mode keeps 64-bit integers exact; the default number mode throws on them.
// @libsql/client publishes ESM-only types, so this CommonJS build loads it with import().
export const connectToLibsql = async (uri: string): Promise<Client> => {
  assertRemoteUri(uri);
  const { createClient } = await import("@libsql/client");
  return createClient({ url: uri, intMode: "bigint" });
};

export const verifyConnection = async (uri: string) => {
  let client: Client | null = null;
  try {
    client = await connectToLibsql(uri);
    await client.execute("SELECT 1");
    return true;
  } catch (error) {
    console.error("Connection verification failed:", error);
    return false;
  } finally {
    client?.close();
  }
};
