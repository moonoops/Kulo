import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase, openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { isProtectedDatabase, openDatabase } from "./protected-sqlite.js";

export async function openDurableStorage(file: string): Promise<SqliteStorage> {
  if (!isProtectedDatabase(file)) return openNodeSqliteStorage(file);
  const db = openDatabase(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=1000");
    // Keep Chord's serial queue, transaction scoping and statement cache.
    return await SqliteStorage.open(new NodeSqliteDatabase(db));
  } catch (error) {
    if (db.isOpen) db.close();
    throw error;
  }
}
