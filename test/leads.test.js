import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('leadsToday persists across separate app instances sharing the same database', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const now = new Date();
  const clock = () => now;
  const mailer = createMailer(db, { delayMs: 0 });

  const app1 = createApp({ db, mailer, clock });
  const app2 = createApp({ db, mailer, clock });
  const s1 = await new Promise((resolve) => {
    const s = app1.listen(0, () => resolve(s));
  });
  const s2 = await new Promise((resolve) => {
    const s = app2.listen(0, () => resolve(s));
  });

  try {
    const createRes = await fetch(`http://127.0.0.1:${s1.address().port}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'a@mail.example', message: 'Hi' }),
    });
    assert.equal(createRes.status, 201);

    const statsRes = await fetch(`http://127.0.0.1:${s2.address().port}/api/stats`);
    assert.equal(statsRes.status, 200);
    const body = await statsRes.json();
    assert.equal(body.leadsToday, 1);
  } finally {
    await new Promise((r) => s1.close(r));
    await new Promise((r) => s2.close(r));
    db.close();
  }
});

test('GET /api/leads executes a constant number of queries (no N+1)', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare(
    'INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)',
  );
  for (let i = 0; i < 50; i++) {
    const info = insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, 'Hello', 'sales', 1);
    if (i % 2 === 0) insertNote.run(Number(info.lastInsertRowid), 1, 'Note', 'Note');
  }

  let queryCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    queryCount += 1;
    return origPrepare(sql);
  };

  try {
    const res = await t.request('/api/leads', { userId: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 50);
    assert.equal(res.body.every((l) => l.owner_name === 'User 1'), true);
    assert.equal(res.body.filter((l) => l.notes_count === 1).length, 25);
    assert.ok(queryCount <= 2, `Expected at most 2 queries for GET /api/leads, got ${queryCount}`);
  } finally {
    t.db.prepare = origPrepare;
    await t.close();
  }
});

test('manager can only see leads belonging to their own team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'manager', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)',
  );
  const salesId = Number(insertLead.run('Sales Lead', 's@mail.example', 'Hi', 'sales').lastInsertRowid);
  const accountsId = Number(insertLead.run('Accounts Lead', 'a@mail.example', 'Hi', 'accounts').lastInsertRowid);

  const listRes = await t.request('/api/leads', { userId: 1 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    listRes.body.map((l) => l.id),
    [salesId],
  );

  const detailRes = await t.request(`/api/leads/${accountsId}`, { userId: 1 });
  assert.equal(detailRes.status, 404);

  await t.close();
});

test('notes created before migration 003 retain their text after migrations run', async () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql']) {
    db.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db.prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)').run('A', 'a@mail.example', 'Hi', 'sales').lastInsertRowid,
  );
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Legacy note text');

  // Run remaining migrations (003, and 004 once added).
  migrate(db);

  const row = db.prepare('SELECT body, content FROM notes WHERE lead_id = ?').get(leadId);
  assert.equal(row.content, 'Legacy note text');

  db.close();
});

test('duplicate submission_id creates only one lead and sends only one thank-you email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Double Tapper',
    email: 'double@mail.example',
    message: 'Need a quote',
    team: 'sales',
    submission_id: 'sub-12345',
  };

  const [r1, r2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await t.close();
});
