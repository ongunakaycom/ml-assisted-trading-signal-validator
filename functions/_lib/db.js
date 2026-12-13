// Shared D1 database helpers for msv-signal-validator Cloudflare Pages Functions.
// `db` is the D1Database binding exposed on `env.DB`.

export async function dbGet(db, sql, params = []) {
  const res = await db.prepare(sql).bind(...params).all();
  return res.results ?? [];
}

export async function dbFirst(db, sql, params = []) {
  return await db.prepare(sql).bind(...params).first();
}

export async function dbRun(db, sql, params = []) {
  return await db.prepare(sql).bind(...params).run();
}

export async function dbTransaction(db, stmts) {
  // D1 executes a batch atomically; manual BEGIN/COMMIT is not supported.
  // stmts: [{sql, params}]
  const prepared = stmts.map((s) => db.prepare(s.sql).bind(...(s.params ?? [])));
  return await db.batch(prepared);
}
