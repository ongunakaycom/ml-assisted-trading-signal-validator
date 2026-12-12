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
  // stmts: [{sql, params}]
  const prep = db.prepare("BEGIN");
  await prep.run();
  try {
    for (const s of stmts) {
      await db.prepare(s.sql).bind(...(s.params ?? [])).run();
    }
    await db.prepare("COMMIT").run();
  } catch (e) {
    try { await db.prepare("ROLLBACK").run(); } catch (_) {}
    throw e;
  }
}
