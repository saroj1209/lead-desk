import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startTestServer } from './helpers.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';
import { createMailer } from '../server/lib/mailer.js';

const digestModuleUrl = new URL('../server/lib/digest.js', import.meta.url).href;

test('digestWindow returns exact IST day bounds even when server TZ is UTC', () => {
  const script = `
    import { digestWindow } from ${JSON.stringify(digestModuleUrl)};
    const w = digestWindow(new Date('2026-12-22T09:00:00+05:30'));
    console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const result = JSON.parse(out.trim());
  assert.equal(result.ymd, '2026-12-21');
  assert.equal(result.start, '2026-12-20T18:30:00.000Z');
  assert.equal(result.end, '2026-12-21T18:29:59.999Z');
});

test('runDigest includes late-night IST leads (00:00-05:30 IST) and excludes out-of-window leads', async () => {
  const t = await startTestServer();
  const insert = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  // Just before 2026-12-21 00:00:00 IST -> excluded
  insert.run('Too Early', 'early@mail.example', 'Hi', 'sales', '2026-12-20T18:29:59.999Z');
  // 2026-12-21 00:30:00 IST (late night) -> included
  insert.run('Late Night', 'late@mail.example', 'Hi', 'sales', '2026-12-20T19:00:00.000Z');
  // 2026-12-21 23:30:00 IST (end of day) -> included
  insert.run('End Of Day', 'eod@mail.example', 'Hi', 'sales', '2026-12-21T18:00:00.000Z');
  // 2026-12-22 00:00:00 IST (next day) -> excluded
  insert.run('Next Day', 'next@mail.example', 'Hi', 'sales', '2026-12-21T18:30:00.000Z');

  const now = new Date('2026-12-22T09:00:00+05:30');
  const summary = await runDigest(t.db, createMailer(t.db), now);
  assert.equal(summary.date, '2026-12-21');
  assert.deepEqual(
    summary.leads.map((l) => l.name),
    ['Late Night', 'End Of Day'],
  );

  const w = digestWindow(now);
  assert.equal(w.start.toISOString(), '2026-12-20T18:30:00.000Z');
  assert.equal(w.end.toISOString(), '2026-12-21T18:29:59.999Z');

  await t.close();
});
