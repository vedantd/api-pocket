const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Db } = require('../dist/db.js');

test('failed rollback discards the connection and preserves the original error', async () => {
  const db = new Db();
  const original = new Error('operation failed');
  const statements = [];
  let released;
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql === 'ROLLBACK') throw new Error('connection lost');
    },
    release(discard) { released = discard; }
  };
  db.pool.connect = async () => client;
  try {
    await assert.rejects(db.tx(async () => { throw original; }), e => e === original);
    assert.deepEqual(statements, ['BEGIN', 'ROLLBACK']);
    assert.equal(released, true);
  } finally { await db.onModuleDestroy(); }
});

test('successful rollback preserves a reusable connection', async () => {
  const db = new Db();
  let released;
  db.pool.connect = async () => ({
    async query() {},
    release(discard) { released = discard; }
  });
  try {
    await assert.rejects(db.tx(async () => { throw new Error('validation failed'); }), /validation failed/);
    assert.equal(released, false);
  } finally { await db.onModuleDestroy(); }
});
