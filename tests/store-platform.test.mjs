import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseStore, StoreConflict } from "../functions/store.mjs";

function platformDb() {
  const rows = [];
  return {
    rows,
    from() {
      const query = {
        operation: "select",
        filters: [],
        record: null,
        select() { return query; },
        eq(column, value) { query.filters.push([column, value]); return query; },
        limit() { return query; },
        insert(record) { query.operation = "insert"; query.record = record; return query; },
        update(record) { query.operation = "update"; query.record = record; return query; },
        delete() { query.operation = "delete"; return query; },
        then(resolve, reject) {
          try {
            const matches = () => query.filters.every(([column, value]) => rows.some(row => row[column] === value));
            if (query.operation === "insert") {
              rows.push({ ...query.record });
              resolve({ data: [{ ...query.record }] });
              return;
            }
            if (query.operation === "update") {
              const row = rows.find(item => matches() && item.revision === query.filters.find(([column]) => column === "revision")?.[1]);
              if (row) Object.assign(row, query.record);
              resolve({ data: row ? [{ ...row }] : [] });
              return;
            }
            if (query.operation === "delete") {
              const index = rows.findIndex(matches);
              if (index >= 0) rows.splice(index, 1);
              resolve({ data: [] });
              return;
            }
            resolve({ data: rows.filter(matches).map(row => ({ ...row })) });
          } catch (error) {
            reject(error);
          }
        },
      };
      return query;
    },
  };
}

test("SupabaseStore 使用平台支持的数组结果而不依赖 maybeSingle", async () => {
  const db = platformDb();
  const store = new SupabaseStore(db);
  const inserted = await store.insert({
    id: "room-1", kind: "room", revision: 1, payload: { encrypted: true },
    updated_at: "2026-11-29T00:00:00.000Z", expires_at: null,
  });
  assert.equal(inserted.id, "room-1");
  assert.equal((await store.get("room", "room-1")).payload.encrypted, true);
  const updated = await store.compareAndSwap({
    kind: "room", id: "room-1", expectedRevision: 1,
    payload: { encrypted: true, version: 2 }, updated_at: "2026-11-29T00:01:00.000Z", expires_at: null,
  });
  assert.equal(updated.revision, 2);
  await assert.rejects(() => store.compareAndSwap({
    kind: "room", id: "room-1", expectedRevision: 1,
    payload: {}, updated_at: "2026-11-29T00:02:00.000Z", expires_at: null,
  }), StoreConflict);
});
