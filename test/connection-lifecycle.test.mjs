/**
 * Connection lifecycle: the idle recycler must not kill work in flight, and a
 * transfer must settle when its connection dies.
 *
 * Regression for 2026-12-03 (session 6ea5019d): a 2.39 GB `ssh_upload` ran into
 * the pool's five-minute idle deadline, the connection was ended mid-transfer,
 * ssh2's `fastPut` callback never fired (a local disconnect feeds the channel no
 * EOF, so its queued requests are never failed), and the tool promise stayed
 * pending forever. The agent step could not finish and could not read its inbox;
 * only a host restart cleared it.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { createSshService } from '../lib/service.mjs';
import { SshPool, withSftp } from '../lib/ssh.mjs';
import { withConnectionLease } from '../lib/tools.mjs';
import { tempDir, toolsFor } from './fake-ssh.mjs';

/**
 * @param {number} ms - milliseconds.
 * @returns {Promise<void>} resolves after the delay.
 */
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Resolve a promise to a tagged outcome so a hang fails the test instead of
 * stalling the whole file.
 *
 * @param {Promise<any>} promise - the call under test.
 * @param {number} [ms] - how long the call is allowed to take.
 * @returns {Promise<{ kind: 'value' | 'error' | 'timeout', value?: any, error?: any }>} the outcome.
 */
async function settleWithin(promise, ms = 1000) {
  const outcome = await Promise.race([
    promise.then((value) => ({ kind: 'value', value }), (error) => ({ kind: 'error', error })),
    delay(ms).then(() => ({ kind: 'timeout' })),
  ]);
  assert.notEqual(outcome.kind, 'timeout', `call did not settle within ${ms} ms`);
  return outcome;
}

/** A fake ssh2 client whose socket lifecycle the test controls. */
function fakePoolClient() {
  const client = new EventEmitter();
  let ended = false;
  client.end = () => {
    ended = true;
    client.emit('close');
  };
  Object.defineProperty(client, 'ended', { get: () => ended });
  client.sftp = (callback) => callback(null, { end() {}, destroy() {} });
  client.exec = () => {};
  return client;
}

/**
 * A pool whose `open` never touches the network.
 *
 * @param {number} idleTimeoutMs - idle deadline used by the pool.
 * @returns {Promise<{ pool: SshPool, client: any }>} the pool and its one connection.
 */
async function poolWithFakeClient(idleTimeoutMs) {
  const pool = new SshPool({ idleTimeoutMs, connectTimeoutMs: 1000 });
  const client = fakePoolClient();
  pool.open = async () => client;
  const profile = {
    name: 'live',
    host: '10.0.0.1',
    port: 22,
    user: 'root',
    auth: 'password',
    passwordRef: 'pw',
    updatedAt: '2026-12-03T00:00:00.000Z',
  };
  await pool.acquire(profile, { resolve: async () => 'secret' });
  return { pool, client };
}

/** An ssh2-like client carrying an SFTP session whose transfers never call back. */
function stuckClient() {
  const client = new EventEmitter();
  client.__dshSshHome = '/root';
  client.__dshSshPlatform = { kind: 'posix', family: 'Linux' };
  let ended = false;
  client.end = () => {
    ended = true;
    client.emit('close');
  };
  Object.defineProperty(client, 'ended', { get: () => ended });
  client.sftp = (callback) => callback(null, {
    mkdir(_target, cb) {
      cb(null);
    },
    // The 2026-12-03 hang: the transfer callback never fires.
    fastPut() {},
    fastGet() {},
    end() {},
    destroy() {},
  });
  return client;
}

// ── SshPool: idle recycling must not interrupt work ───────────────────────────

test('the idle recycler leaves a connection open while a tool call is running', async () => {
  const { pool, client } = await poolWithFakeClient(40);
  pool.beginOperation();
  await delay(160); // several idle windows
  assert.equal(client.ended, false, 'an in-flight operation must keep its connection');
  pool.endOperation();
});

test('the idle recycler closes the connection after the last operation ends', async () => {
  const { pool, client } = await poolWithFakeClient(40);
  pool.beginOperation();
  await delay(100);
  pool.endOperation();
  await delay(120);
  assert.equal(client.ended, true, 'once idle again the connection must be recycled');
});

test('nested operations keep the lease until the outermost one ends', async () => {
  const { pool, client } = await poolWithFakeClient(40);
  pool.beginOperation();
  pool.beginOperation();
  pool.endOperation();
  await delay(100);
  assert.equal(client.ended, false, 'one finished operation must not release a busy pool');
  pool.endOperation();
  await delay(120);
  assert.equal(client.ended, true);
});

test('service.withOperation leases the pool for the whole call, including failures', async (t) => {
  const service = createSshService({
    ctx: { get: () => undefined },
    dshHome: tempDir(t),
    options: () => ({ defaultHost: '', maxOutputBytes: 65536, connectTimeoutMs: 1000 }),
  });
  assert.equal(service.pool.operations, 0);
  const observed = await service.withOperation(async () => service.pool.operations);
  assert.equal(observed, 1, 'the pool must be busy while the call runs');
  assert.equal(service.pool.operations, 0, 'the lease must be released afterwards');
  await assert.rejects(service.withOperation(async () => {
    throw new Error('boom');
  }), /boom/);
  assert.equal(service.pool.operations, 0, 'a failed call must still release the lease');
});

test('withConnectionLease routes every call through service.withOperation', async () => {
  const events = [];
  const service = {
    withOperation: async (operation) => {
      events.push('begin');
      try {
        return await operation();
      } finally {
        events.push('end');
      }
    },
  };
  const original = async (args) => {
    events.push(`execute:${args.value}`);
    return 'ok';
  };
  const leased = withConnectionLease({ name: 'ssh_x', execute: original }, service);
  assert.equal(leased.name, 'ssh_x');
  assert.notEqual(leased.execute, original, 'the registered definition must carry the leased execute');
  assert.equal(await leased.execute({ value: 1 }, {}), 'ok');
  assert.deepEqual(events, ['begin', 'execute:1', 'end']);

  const failing = withConnectionLease({ name: 'ssh_y', execute: async () => {
    throw new Error('boom');
  } }, service);
  events.length = 0;
  await assert.rejects(failing.execute({}, {}), /boom/);
  assert.deepEqual(events, ['begin', 'end'], 'the lease must be released when the tool throws');
});

// ── withSftp: a dead connection must settle the call ──────────────────────────

test('withSftp rejects instead of hanging when the connection closes mid-transfer', async () => {
  const client = new EventEmitter();
  client.sftp = (callback) => callback(null, { end() {}, destroy() {} });
  const pending = withSftp(client, () => new Promise(() => {}));
  setTimeout(() => client.emit('close'), 10);
  const outcome = await settleWithin(pending);
  assert.equal(outcome.kind, 'error', 'the transfer must fail, not hang');
  assert.match(String(outcome.error.message), /连接在操作完成前断开/);
});

test('withSftp rejects when the caller already aborted, without opening a session', async () => {
  const client = new EventEmitter();
  let opened = false;
  client.sftp = (callback) => {
    opened = true;
    callback(null, { end() {}, destroy() {} });
  };
  const controller = new AbortController();
  controller.abort();
  const outcome = await settleWithin(withSftp(client, () => new Promise(() => {}), { signal: controller.signal }));
  assert.equal(outcome.kind, 'error');
  assert.match(String(outcome.error.message), /取消/);
  assert.equal(opened, false, 'a pre-aborted call must not touch the connection');
});

test('withSftp settles a transfer that is cancelled mid-flight', async () => {
  const client = new EventEmitter();
  client.sftp = (callback) => callback(null, { end() {}, destroy() {} });
  const controller = new AbortController();
  const pending = withSftp(client, () => new Promise(() => {}), { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  const outcome = await settleWithin(pending);
  assert.equal(outcome.kind, 'error');
  assert.match(String(outcome.error.message), /取消/);
});

test('withSftp still resolves a normal operation and removes its listeners', async () => {
  const client = new EventEmitter();
  const session = { ended: false, end() { this.ended = true; }, destroy() {} };
  client.sftp = (callback) => callback(null, session);
  assert.equal(await withSftp(client, async () => 42), 42);
  assert.equal(session.ended, true, 'the session must be closed');
  assert.equal(client.listenerCount('close'), 0, 'the guard must not leak a close listener');
  assert.equal(client.listenerCount('error'), 0, 'the guard must not leak an error listener');
});

test('withSftp propagates a channel error as a readable failure', async () => {
  const client = new EventEmitter();
  client.sftp = (callback) => callback(null, { end() {}, destroy() {} });
  const pending = withSftp(client, () => new Promise(() => {}));
  setTimeout(() => client.emit('error', new Error('ECONNRESET')), 10);
  const outcome = await settleWithin(pending);
  assert.equal(outcome.kind, 'error');
  assert.match(String(outcome.error.message), /SSH 连接错误/);
});

// ── Tool level: a dropped connection yields an error result ───────────────────

test('the transfer tools declare a deadline so a hang becomes TOOL_TIMEOUT', () => {
  const { byName } = toolsFor();
  for (const name of ['ssh_upload', 'ssh_download']) {
    const tool = byName.get(name);
    assert.equal(typeof tool.timeoutMs, 'number', `${name} must declare timeoutMs`);
    assert.ok(tool.timeoutMs > 0, `${name} timeoutMs must be positive`);
  }
});

test('ssh_upload settles with an error result when the connection drops mid-transfer', async (t) => {
  const { byName, fake } = toolsFor();
  const client = stuckClient();
  fake.service.clientFor = async () => client;
  const dir = tempDir(t);
  const local = path.join(dir, 't1207_pkg.tar');
  fs.writeFileSync(local, 'x'.repeat(64));
  const pending = byName.get('ssh_upload').execute({ localPath: local, remotePath: '/root/t1207_pkg.tar' });
  setTimeout(() => client.emit('close'), 10);
  const outcome = await settleWithin(pending);
  assert.equal(outcome.kind, 'value', 'the tool must return a result, not reject');
  assert.equal(outcome.value.ok, false);
  assert.match(outcome.value.summary, /断开/);
});

test('ssh_upload settles when the caller aborts mid-transfer', async (t) => {
  const { byName, fake } = toolsFor();
  const client = stuckClient();
  fake.service.clientFor = async () => client;
  const dir = tempDir(t);
  const local = path.join(dir, 't1207_pkg.tar');
  fs.writeFileSync(local, 'x'.repeat(64));
  const controller = new AbortController();
  const pending = byName.get('ssh_upload').execute(
    { localPath: local, remotePath: '/root/t1207_pkg.tar' },
    { signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 10);
  const outcome = await settleWithin(pending);
  assert.equal(outcome.kind, 'value');
  assert.equal(outcome.value.ok, false);
  assert.match(outcome.value.summary, /取消/);
});

test('a normal upload is unaffected by the lifecycle guard', async (t) => {
  const { byName } = toolsFor();
  const dir = tempDir(t);
  const local = path.join(dir, 'small.bin');
  fs.writeFileSync(local, 'hello');
  const value = await byName.get('ssh_upload').execute({ localPath: local, remotePath: '/root/small.bin' });
  assert.equal(value.ok, true);
  assert.equal(value.bytes, 5);
});
