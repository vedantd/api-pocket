const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Db } = require('../dist/db.js');
const { Worker } = require('../dist/worker.js');

const A = '10000000-0000-4000-8000-000000000001';
const B = '10000000-0000-4000-8000-000000000002';
const APPOINTMENT = '40000000-0000-4000-8000-000000000001';
const B_POLICY = '30000000-0000-4000-8000-000000000002';
const B_PATIENT = '20000000-0000-4000-8000-000000000002';

function connect(env, expectedRole) {
  const value = process.env[env];
  if (!value) throw new Error(env + ' is required; run against a disposable mock-mode database');
  const url = new URL(value);
  assert.equal(url.username, expectedRole, 'Test must exercise the actual restricted DB role');
  assert.equal(url.pathname, '/clearcheck', 'Test requires the disposable demo database');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), 'Refusing to run fault tests against a non-local DB');
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = value;
  try { return new Db(); }
  finally {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  }
}

test('RLS fails closed and tenant context is transaction-local, including rollback', async () => {
  const db = connect('TEST_API_DATABASE_URL', 'clearcheck_api');
  // Limit concurrency to one physical client so that we exercise pool reuse.
  try {
    const role = await db.pool.query('SELECT current_user AS name');
    assert.equal(role.rows[0].name, 'clearcheck_api');
    const before = await db.pool.query('SELECT organization_id FROM patients');
    assert.equal(before.rowCount, 0);
    const a = await db.tenant(A, c => c.query('SELECT DISTINCT organization_id, pg_backend_pid() AS pid FROM patients'));
    assert.equal(a.rowCount, 1);
    assert.equal(a.rows[0].organization_id, A);
    const b = await db.tenant(B, c => c.query('SELECT DISTINCT organization_id, pg_backend_pid() AS pid FROM patients'));
    assert.equal(b.rowCount, 1);
    assert.equal(b.rows[0].organization_id, B);
    assert.equal(a.rows[0].pid, b.rows[0].pid, 'Expected sequential reuse of one idle client');
    await assert.rejects(db.tenant(A, async c => {
      await c.query('SELECT organization_id FROM patients');
      throw new Error('intentional transaction failure');
    }), /intentional transaction failure/);
    const after = await db.pool.query("SELECT pg_backend_pid() AS pid, nullif(current_setting('app.organization_id',true),'') AS tenant");
    assert.equal(after.rows[0].pid, a.rows[0].pid);
    assert.equal(after.rows[0].tenant, null);
    assert.equal((await db.pool.query('SELECT * FROM patients')).rowCount, 0);
  } finally { await db.onModuleDestroy(); }
});

test('RLS blocks cross-tenant inserts and composite foreign keys block cross-tenant references', async () => {
  const db = connect('TEST_API_DATABASE_URL', 'clearcheck_api');
  try {
    await assert.rejects(
      db.tenant(A, c => c.query('INSERT INTO patients VALUES ($1,$2,$3,$4,$5)', [B,randomUUID(),'Synthetic','Blocked','1980-01-01'])),
      e => e.code === '42501'
    );
    await assert.rejects(
      db.tenant(A, c => c.query('INSERT INTO appointments VALUES ($1,$2,$3,$4,now())', [A,randomUUID(),B_PATIENT,B_POLICY])),
      e => e.code === '23503'
    );
  } finally { await db.onModuleDestroy(); }
});

test('one in-flight job per appointment; concurrent claims and expired lease fencing', { timeout: 20000 }, async () => {
  const api = connect('TEST_API_DATABASE_URL', 'clearcheck_api');
  const workerDb = connect('TEST_WORKER_DATABASE_URL', 'clearcheck_worker');
  const id = randomUUID();
  let releaseProvider;
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const gate = new Promise(resolve => { releaseProvider = resolve; });
  let firstTick;
  let calls = 0;
  let timer;
  const provider = {
    async check() {
      calls++;
      notifyStarted();
      await gate;
      return { id: 'synthetic-provider-reference', plans: [] };
    }
  };
  try {
    const pending = await workerDb.pool.query("SELECT count(*)::int AS n FROM verifications WHERE status IN ('QUEUED','PROCESSING')");
    assert.equal(pending.rows[0].n, 0, 'Stop background worker and drain queue before fault tests');
    const insert = (jobId) => api.tenant(A, c => c.query(
      'INSERT INTO verifications(id,organization_id,appointment_id,idempotency_key,request_hash,request_snapshot) VALUES($1,$2,$3,$4,$5,$6)',
      [jobId,A,APPOINTMENT,randomUUID(),'synthetic-test-hash',JSON.stringify({request:{},scenario:'active'})]
    ));
    await insert(id);
    await assert.rejects(insert(randomUUID()), e => e.code === '23505' && e.constraint === 'one_inflight_per_appointment');

    const first = new Worker(workerDb, provider);
    const second = new Worker(workerDb, provider);
    firstTick = first.tick();
    await Promise.race([
      started,
      firstTick.then(() => { throw new Error('First worker finished without reaching provider'); }),
      new Promise((_,reject) => { timer = setTimeout(() => reject(new Error('Worker failed to claim job')), 5000); })
    ]);
    clearTimeout(timer);
    assert.equal(await second.tick(), false, 'Second worker must not claim the same in-flight job');
    assert.equal(calls, 1);
    // Simulate the first worker losing its lease while the provider call is outstanding.
    const expired = await workerDb.pool.query("UPDATE verifications SET lease_until=now()-interval '1 second' WHERE id=$1 AND status='PROCESSING'", [id]);
    assert.equal(expired.rowCount, 1);
    assert.equal(await second.tick(), false, 'Expired ambiguous job must not be replayed');
    releaseProvider();
    assert.equal(await firstTick, true);

    const final = await workerDb.pool.query('SELECT status,error_code,result,attempts,lease_token FROM verifications WHERE id=$1', [id]);
    assert.deepEqual(final.rows[0], {status:'NEEDS_REVIEW',error_code:'LEASE_EXPIRED_OUTCOME_UNCERTAIN',result:null,attempts:1,lease_token:null});
    const events = await workerDb.pool.query('SELECT event FROM audit_events WHERE verification_id=$1 ORDER BY id', [id]);
    assert.deepEqual(events.rows.map(r=>r.event), ['PROCESSING','LEASE_EXPIRED']);
    assert.equal(calls, 1, 'Late response must not trigger a retry or overwrite the review state');
  } finally {
    clearTimeout(timer);
    releaseProvider();
    if (firstTick) await firstTick.catch(() => {});
    await Promise.all([api.onModuleDestroy(), workerDb.onModuleDestroy()]);
  }
});
