import assert from "node:assert/strict";
import test from "node:test";
import { database } from "./helpers/d1.mjs";

test("fresh D1 schema prevents duplicate events and rolls back failed batches", async t => {
  const db = database();
  t.after(() => db.sqlite.close());
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO transitions VALUES ('e','api',NULL,'UP','DOWN',1)"),
    db.prepare("INSERT INTO notification_outbox(event_id,message,created_at,next_attempt) VALUES ('missing','m',1,1)")
  ]), /FOREIGN KEY/);
  assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM transitions").get().n, 0);
  await db.batch([
    db.prepare("INSERT INTO transitions VALUES ('e','api',NULL,'UP','DOWN',1)"),
    db.prepare("INSERT INTO notification_outbox(event_id,message,created_at,next_attempt) VALUES ('e','m',1,1)")
  ]);
  await assert.rejects(
    db.prepare("INSERT INTO transitions VALUES ('e','api',NULL,'UP','DOWN',1)").run(),
    /UNIQUE/
  );
});
