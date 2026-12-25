import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodeDb } from '../site/src/db/node.js';

test('calls before open and after a kill reject with DB_GONE', async () => {
  const db = openNodeDb();
  await assert.rejects(db.query('select 1'), { code: 'DB_GONE' });
  await db.open();
  const slow = db.query('select pg_sleep(0.05)');
  await db.kill();
  await assert.rejects(slow, { code: 'DB_GONE' });
  assert.equal(db.isOpen, false);
});

test('calls made while opening wait for the database', async () => {
  const db = openNodeDb();
  const opening = db.open();
  assert.equal((await db.query('select 1 as n')).rows[0].n, 1);
  await opening;
  await db.close();
});

test('a transaction is all or nothing and SQLSTATE survives', async () => {
  const db = openNodeDb();
  await db.open();
  await db.exec('create table t(id bigint primary key)');
  await assert.rejects(
    db.tx([{ sql: 'insert into t values ($1)', params: [1] }, { sql: 'insert into t values ($1)', params: [1] }]),
    { code: '23505' });
  assert.equal((await db.query('select count(*)::int as n from t')).rows[0].n, 0);
  const [insert] = await db.tx([{ sql: 'insert into t select g from generate_series(1, 3) g' }]);
  assert.equal(insert.affected, 3);
  assert.equal(typeof (await db.query('select id from t limit 1')).rows[0].id, 'number');
  await db.close();
});

test('a new process handle on the same directory sees committed rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'underpin-'));
  try {
    const first = openNodeDb({ dir });
    await first.open();
    await first.exec('create table t(id int); insert into t values (1), (2)');
    await first.close();
    const second = openNodeDb({ dir });
    await second.open();
    assert.equal((await second.query('select count(*)::int as n from t')).rows[0].n, 2);
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a kill in the instant Postgres creates its lock file does not lock the data away', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'underpin-'));
  try {
    const first = openNodeDb({ dir });
    await first.open();
    await first.exec('create table t(id int); insert into t values (1), (2), (3)');
    await first.close();
    writeFileSync(join(dir, 'postmaster.pid'), '');
    const second = openNodeDb({ dir });
    await second.open();
    assert.equal((await second.query('select count(*)::int as n from t')).rows[0].n, 3);
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
