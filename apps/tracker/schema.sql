-- The one table of the node directory. Create it once per deployment with
--   wrangler d1 execute <database name> --remote --file schema.sql
-- The primary key is the only index: a WITHOUT ROWID table keeps its rows in that index itself.
CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY, record TEXT NOT NULL, updated_at INTEGER NOT NULL
) WITHOUT ROWID;
