import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

export function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../../schema.sql", import.meta.url), "utf8"));
  let queue = Promise.resolve();
  const db = {
    sqlite,
    fail: false,
    prepare(sql) {
      let args = [];
      const statement = {
        bind(...values) { args = values; return statement; },
        async all() {
          if (db.fail) throw new Error("D1 unavailable");
          const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
          const results = sqlite.prepare(sql).all(...args);
          const changes = Number(sqlite.prepare("SELECT changes() AS n").get().n);
          return {
            success: true, results: results.map(row => ({ ...row })),
            meta: { changes, rows_read: results.length,
              rows_written: Number(sqlite.prepare("SELECT total_changes() AS n").get().n - before) }
          };
        },
        async run() { return statement.all(); }
      };
      return statement;
    },
    batch(statements) {
      const run = async () => {
        if (db.fail) throw new Error("D1 unavailable");
        sqlite.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.all());
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      };
      queue = queue.then(run, run);
      return queue;
    }
  };
  return db;
}
