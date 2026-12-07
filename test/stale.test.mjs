/**
 * Offline tests for the starred-server health rules (`lib/stale.mjs`) and for the
 * stale round on a real service instance with an injected probe and clock.
 *
 * No network: a fake `probe` decides which hosts "connect", and `now` is a mutable
 * clock. The service writes into a `mkdtemp` dsh home, never the real `~/.dsh`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_CHECK_HOURS,
  DEFAULT_DELETE_DAYS,
  HEALTH_VERSION,
  MAX_CHECK_HOURS,
  MAX_DELETE_DAYS,
  failureDays,
  healthFilePath,
  isDeleteCandidate,
  nextRoundDelayMs,
  readHealth,
  recordProbe,
  removedServersFilePath,
  writeHealth,
  emptyHealth,
} from '../lib/stale.mjs';
import { createSshService } from '../lib/service.mjs';
import { startStaleWatcher } from '../lib/stale-watch.mjs';
import { serversFilePath } from '../lib/profiles.mjs';

/** A throwaway dsh home removed with the test. */
function tempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ssh-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

// ─────────────────────────────── pure rules ───────────────────────────────────

test('defaults and bounds are the documented ones', () => {
  assert.equal(DEFAULT_CHECK_HOURS, 6);
  assert.equal(DEFAULT_DELETE_DAYS, 30);
  assert.equal(MAX_CHECK_HOURS, 168);
  assert.equal(MAX_DELETE_DAYS, 365);
});

test('recordProbe: success clears the failure streak, failure starts it once', () => {
  const first = recordProbe(undefined, { ok: false, at: iso(T0), error: 'connect ECONNREFUSED' });
  assert.equal(first.failureSince, iso(T0));
  assert.equal(first.lastCheckedAt, iso(T0));
  assert.equal(first.lastError, 'connect ECONNREFUSED');
  assert.equal(first.lastOkAt, '');

  // A later failure keeps the ORIGINAL start time — that is what "连续 n 天" means.
  const second = recordProbe(first, { ok: false, at: iso(T0 + DAY), error: 'timeout' });
  assert.equal(second.failureSince, iso(T0));
  assert.equal(second.lastError, 'timeout');

  // Any success resets everything.
  const third = recordProbe(second, { ok: true, at: iso(T0 + 2 * DAY) });
  assert.equal(third.failureSince, '');
  assert.equal(third.lastOkAt, iso(T0 + 2 * DAY));
  assert.equal(third.lastError, '');
});

test('recordProbe clips an enormous error instead of storing it whole', () => {
  const entry = recordProbe(undefined, { ok: false, at: iso(T0), error: 'x'.repeat(5000) });
  assert.ok(entry.lastError.length <= 300);
});

test('failureDays counts whole days and is null when not failing', () => {
  assert.equal(failureDays(undefined, iso(T0)), null);
  assert.equal(failureDays({ failureSince: '' }, iso(T0)), null);
  assert.equal(failureDays({ failureSince: iso(T0) }, iso(T0 + DAY - 1)), 0);
  assert.equal(failureDays({ failureSince: iso(T0) }, iso(T0 + DAY)), 1);
  assert.equal(failureDays({ failureSince: iso(T0) }, iso(T0 + 3 * DAY + 12 * 60 * 60 * 1000)), 3);
});

test('isDeleteCandidate: threshold, disabled=0, and never after a success', () => {
  const failing = { failureSince: iso(T0), lastOkAt: '', lastError: 'down' };
  assert.equal(isDeleteCandidate(failing, iso(T0 + 30 * DAY - 1), 30), false);
  assert.equal(isDeleteCandidate(failing, iso(T0 + 30 * DAY), 30), true);
  // 0 means "record only, never delete".
  assert.equal(isDeleteCandidate(failing, iso(T0 + 300 * DAY), 0), false);
  // A success at/after the streak start means it is not a running streak.
  assert.equal(isDeleteCandidate({ failureSince: iso(T0), lastOkAt: iso(T0 + DAY) }, iso(T0 + 60 * DAY), 30), false);
  // No entry / no failure start: never a candidate.
  assert.equal(isDeleteCandidate(undefined, iso(T0 + 60 * DAY), 30), false);
  assert.equal(isDeleteCandidate({ lastCheckedAt: iso(T0) }, iso(T0 + 60 * DAY), 30), false);
});

test('nextRoundDelayMs: hours, 1-hour floor for config polling, and 0 = poll only', () => {
  assert.equal(nextRoundDelayMs(6), 6 * 60 * 60 * 1000);
  assert.equal(nextRoundDelayMs(0), 10 * 60 * 1000);
  assert.equal(nextRoundDelayMs(-1), 10 * 60 * 1000);
  assert.equal(nextRoundDelayMs(MAX_CHECK_HOURS + 100), MAX_CHECK_HOURS * 60 * 60 * 1000);
});

// ─────────────────────────────── health file ──────────────────────────────────

test('health file round-trips and tolerates missing/corrupt content', (t) => {
  const home = tempHome(t);
  const file = healthFilePath(home);
  const missing = readHealth(file);
  assert.equal(missing.error, '');
  assert.deepEqual(missing.health, emptyHealth());

  writeHealth(file, { version: HEALTH_VERSION, servers: { a: { failureSince: iso(T0) } } });
  const read = readHealth(file);
  assert.equal(read.error, '');
  assert.equal(read.health.servers.a.failureSince, iso(T0));

  fs.writeFileSync(file, '{ not json', 'utf8');
  const corrupt = readHealth(file);
  assert.match(corrupt.error, /not valid JSON/);
  assert.deepEqual(corrupt.health, emptyHealth());
});

// ───────────────────────────── service stale round ────────────────────────────

/** The error a fake probe throws for a "connection-level" failure. */
const DOWN = 'connect ECONNREFUSED 10.0.0.9:22';
/** The error a fake probe throws for a local/config failure (must NOT count). */
const LOCAL = 'dsh-ssh: no password stored for "nopass" — open the settings page';

/** Build a service whose probe is a scripted fake and whose clock is ours. */
function makeService(t, options = {}) {
  const home = tempHome(t);
  /** @type {{ now: number, probed: string[], failing: Set<string>, logs: string[] }} */
  const state = { now: T0, probed: [], failing: new Set(), logs: [], probeHook: /** @type {null | ((profile: any) => Promise<void>)} */ (null) };
  const settings = {
    defaultHost: '',
    maxOutputBytes: 65536,
    connectTimeoutMs: 1000,
    hostKeyPolicy: 'off',
    knownHostsFile: path.join(home, 'known_hosts'),
    staleCheckHours: 6,
    staleDeleteDays: 30,
    ...options,
  };
  const service = createSshService({
    ctx: {},
    dshHome: home,
    options: () => settings,
    deps: {
      now: () => state.now,
      probe: async (profile) => {
        state.probed.push(String(profile.name));
        if (typeof state.probeHook === 'function') await state.probeHook(profile);
        if (state.failing.has(String(profile.name))) throw new Error(DOWN);
      },
      logger: { info: (message) => state.logs.push(message), warn: (message) => state.logs.push(message) },
    },
  });
  return { home, service, state, settings };
}

test('staleRound probes only unstarred servers and never touches starred ones', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'keep', host: '10.0.0.1', user: 'root' });
  await service.addServer({ name: 'disposable', host: '10.0.0.2', user: 'root' });
  state.failing.add('keep');
  await service.starServer('keep', true);

  const summary = await service.staleRound();
  assert.equal(summary.checked, 1);
  assert.equal(summary.skipped, 1);
  assert.deepEqual(state.probed, ['disposable'], 'the starred server must not be probed');
  const keep = await service.getServer('keep');
  assert.equal(keep.starred, true);
  assert.equal(keep.lastCheckAt, '', 'a starred server keeps no probe history');
});

test('staleRound removes an unstarred server only after the configured days, with a backup', async (t) => {
  const { home, service, state } = makeService(t);
  await service.addServer({ name: 'gone', host: '10.0.0.9', user: 'root' });
  await service.addServer({ name: 'kept', host: '10.0.0.10', user: 'root' });
  state.failing.add('gone');

  // Day 0: first failure starts the clock; nothing is removed.
  let summary = await service.staleRound();
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.removed, []);
  let gone = await service.getServer('gone');
  assert.equal(gone.failureSince, iso(T0));
  assert.equal(gone.failureDays, 0);

  // Day 29: still below 30 days.
  state.now = T0 + 29 * DAY;
  summary = await service.staleRound();
  assert.deepEqual(summary.removed, []);
  gone = await service.getServer('gone');
  assert.equal(gone.failureDays, 29);

  // Day 30: removed; the profile is archived in removed-servers.jsonl.
  state.now = T0 + 30 * DAY;
  summary = await service.staleRound();
  assert.deepEqual(summary.removed, ['gone']);
  const listed = await service.listServers();
  assert.deepEqual(listed.map((server) => server.name), ['kept']);
  const archive = fs.readFileSync(removedServersFilePath(home), 'utf8').trim().split('\n');
  assert.equal(archive.length, 1);
  const record = JSON.parse(archive[0]);
  assert.equal(record.profile.name, 'gone');
  assert.equal(record.profile.host, '10.0.0.9');
  assert.match(record.reason, /stale-30d/);
  // The store on disk no longer has it, and the password reference survives (it lives
  // in the credential store, and a re-add with the same name reuses it).
  const store = JSON.parse(fs.readFileSync(serversFilePath(home), 'utf8'));
  assert.equal(store.servers.gone, undefined);
});

test('a success in between resets the clock, so a flapping server is never removed', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'flap', host: '10.0.0.3', user: 'root' });
  state.failing.add('flap');
  await service.staleRound(); // failureSince = day 0

  state.now = T0 + 20 * DAY;
  state.failing.delete('flap'); // it came back
  await service.staleRound();
  let view = await service.getServer('flap');
  assert.equal(view.failureSince, '');
  assert.equal(view.lastOkAt, iso(T0 + 20 * DAY));

  state.now = T0 + 40 * DAY;
  state.failing.add('flap'); // fails again, new streak starts now
  await service.staleRound();
  view = await service.getServer('flap');
  assert.equal(view.failureSince, iso(T0 + 40 * DAY));
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, [], 'the old streak must not carry over');
});

test('staleCheckHours=0 disables probing, and staleDeleteDays=0 disables deletion', async (t) => {
  const off = makeService(t, { staleCheckHours: 0 });
  await off.service.addServer({ name: 'a', host: '10.0.0.4', user: 'root' });
  off.state.failing.add('a');
  const summary = await off.service.staleRound();
  assert.equal(summary.checked, 0);
  assert.deepEqual(off.state.probed, []);
  assert.equal((await off.service.getServer('a')).failureSince, '');

  const noDelete = makeService(t, { staleDeleteDays: 0 });
  await noDelete.service.addServer({ name: 'b', host: '10.0.0.5', user: 'root' });
  noDelete.state.failing.add('b');
  await noDelete.service.staleRound();
  noDelete.state.now = T0 + 400 * DAY;
  const after = await noDelete.service.staleRound();
  assert.deepEqual(after.removed, []);
  assert.equal((await noDelete.service.getServer('b')).failureDays, 400);
});

test('a failed backup aborts the removal (never delete without a recoverable copy)', async (t) => {
  const { home, service, state } = makeService(t);
  await service.addServer({ name: 'gone', host: '10.0.0.7', user: 'root' });
  state.failing.add('gone');
  await service.staleRound(); // failureSince = T0
  // Make the archive path unwritable by putting a DIRECTORY where the file goes.
  fs.mkdirSync(removedServersFilePath(home), { recursive: true });
  state.now = T0 + 31 * DAY;
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, [], 'no removal when the backup cannot be written');
  const listed = await service.listServers();
  assert.deepEqual(listed.map((server) => server.name), ['gone'], 'the profile must survive');
});

test('a star toggled during a round prevents the pending removal', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'rescue', host: '10.0.0.11', user: 'root' });
  state.failing.add('rescue');
  await service.staleRound(); // failureSince = T0
  state.now = T0 + 40 * DAY;
  // Star it before the round's deletion pass runs. The round's probe still fails,
  // but the deletion pass re-reads the store and must see the star.
  await service.starServer('rescue', true);
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, []);
  assert.equal((await service.getServer('rescue')).starred, true);
});
test('a rename during a round does not reset the failure streak', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'old', host: '10.0.0.8', user: 'root' });
  state.failing.add('old');
  await service.staleRound(); // failureSince = T0
  // Rename the server from inside the next round's probe: the round's stale
  // health snapshot must not overwrite the rename's migration (which would reset
  // the clock and let a dead server dodge cleanup forever).
  state.failing.delete('old');
  state.failing.add('renamed');
  state.probeHook = async (profile) => {
    if (String(profile.name) === 'old') {
      state.probeHook = null;
      await service.updateServer({ name: 'old', renameTo: 'renamed' });
    }
  };
  state.now = T0 + DAY;
  await service.staleRound();
  const view = await service.getServer('renamed');
  assert.equal(view.failureSince, iso(T0), 'the streak survives the in-round rename');
  state.now = T0 + 31 * DAY;
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, ['renamed']);
});

test('a renamed server keeps its failure streak (rename cannot dodge cleanup)', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'old', host: '10.0.0.6', user: 'root' });
  state.failing.add('old');
  await service.staleRound();
  await service.updateServer({ name: 'old', renameTo: 'new' });
  state.failing.delete('old');
  state.failing.add('new');
  const view = await service.getServer('new');
  assert.equal(view.failureSince, iso(T0), 'the health entry follows the rename');
  state.now = T0 + 30 * DAY;
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, ['new']);
});

// ─────────────── regressions for the destructive paths (review EXP1–EXP4) ───────────────

test('local config errors never advance the deletion clock (EXP1)', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'nopass', host: '10.0.0.20', user: 'root' });
  // Simulate "no password stored" / "private key unreadable": a local error.
  const originalProbe = state.probeHook;
  state.probeHook = async () => {
    if (originalProbe !== null) await originalProbe();
    throw new Error(LOCAL);
  };
  for (const day of [0, 10, 31, 365]) {
    state.now = T0 + day * DAY;
    const summary = await service.staleRound();
    if (day > 0) assert.equal(summary.notCounted, 1, `day ${day}: local error must be counted as notCounted`);
    assert.deepEqual(summary.removed, [], `day ${day}: a local error must never remove the profile`);
  }
  const view = await service.getServer('nopass');
  assert.equal(view.failureSince, '', 'a local error must not start a failure streak');
  assert.match(view.lastError, /no password stored/);
  assert.equal((await service.listServers()).length, 1);
});

test('changing the connection identity resets the failure streak (EXP2)', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'moved', host: '10.0.0.21', user: 'root' });
  state.failing.add('moved');
  await service.staleRound(); // streak starts at T0
  state.now = T0 + 29 * DAY;
  await service.staleRound();
  // The user fixes the host on day 29 (new machine, new IP).
  await service.updateServer({ name: 'moved', host: '10.0.0.22' });
  assert.equal((await service.getServer('moved')).failureSince, '', 'a new host must start a new clock');
  state.now = T0 + 30 * DAY;
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, [], 'one failure against the NEW host must not delete it');
  assert.equal((await service.getServer('moved')).failureSince, iso(T0 + 30 * DAY));
});

test('starring and unstarring resets the streak, so unstar does not delete instantly (EXP3)', async (t) => {
  const { service, state } = makeService(t);
  await service.addServer({ name: 'frozen', host: '10.0.0.23', user: 'root' });
  state.failing.add('frozen');
  await service.staleRound(); // streak starts at T0
  await service.starServer('frozen', true);
  assert.equal((await service.getServer('frozen')).failureSince, '', 'starring clears the frozen streak');
  state.now = T0 + 60 * DAY;
  // While starred there is no probing; then the user unstars.
  await service.starServer('frozen', false);
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, [], 'unstar must not delete using a stale streak');
  const view = await service.getServer('frozen');
  assert.equal(view.failureSince, iso(T0 + 60 * DAY), 'a fresh streak starts at the first failure after unstar');
});

test('re-adding a name does not inherit a leftover health entry (EXP4)', async (t) => {
  const { home, service, state } = makeService(t);
  // Leave a stale health entry for a name that does not exist yet.
  writeHealth(healthFilePath(home), {
    version: HEALTH_VERSION,
    servers: { revived: { lastCheckedAt: iso(T0), lastOkAt: '', failureSince: iso(T0), lastError: 'old' } },
  });
  await service.addServer({ name: 'revived', host: '10.0.0.24', user: 'root' });
  assert.equal(readHealth(healthFilePath(home)).health.servers.revived, undefined, 'add must drop the leftover entry');
  state.failing.add('revived');
  state.now = T0 + 31 * DAY;
  const summary = await service.staleRound();
  assert.deepEqual(summary.removed, [], 'the new profile must start its own clock');
  assert.equal((await service.getServer('revived')).failureSince, iso(T0 + 31 * DAY));
});

// ───────────────────────── order / pin through the service ─────────────────────

test('the service lists profiles in user order and supports move/pin', async (t) => {
  const { home, service } = makeService(t);
  for (const name of ['alpha', 'beta', 'gamma']) await service.addServer({ name, host: `10.9.0.${name.length}`, user: 'root' });
  assert.deepEqual((await service.listServers()).map((server) => server.name), ['alpha', 'beta', 'gamma']);

  const moved = await service.moveServer('gamma', 'up');
  assert.equal(moved.moved, true);
  assert.deepEqual((await service.listServers()).map((server) => server.name), ['alpha', 'gamma', 'beta']);

  const pinned = await service.pinServer('beta', true);
  assert.equal(pinned.pinned, true);
  assert.deepEqual((await service.listServers()).map((server) => server.name), ['beta', 'alpha', 'gamma'], 'pinned first');

  await service.pinServer('beta', false);
  assert.deepEqual((await service.listServers()).map((server) => server.name), ['alpha', 'gamma', 'beta'], 'unpin appends to the normal group');

  // Boundary: the first normal server cannot move above the pinned group.
  await service.pinServer('gamma', true);
  const blocked = await service.moveServer('alpha', 'up');
  assert.equal(blocked.moved, false);
  assert.deepEqual((await service.listServers()).map((server) => server.name), ['gamma', 'alpha', 'beta']);

  // Persistence: pinned/order are in servers.json, not only in memory.
  const raw = JSON.parse(fs.readFileSync(serversFilePath(home), 'utf8'));
  assert.equal(raw.servers.gamma.pinned, true);
  assert.equal(raw.servers.gamma.order, 1);
  assert.equal(raw.servers.alpha.order, 0);
  assert.equal(raw.servers.beta.order, 2);
});

test('the watcher runs a round after the startup delay and stops on dispose', async () => {
  let rounds = 0;
  let disposed = false;
  const watcher = startStaleWatcher({
    service: { staleRound: async () => { rounds += 1; return { checked: 0, ok: 0, failed: 0, removed: [], skipped: 0, healthError: '' }; } },
    options: () => ({ staleCheckHours: 0 }), // 0 -> only the 10-minute config poll; the test disposes first
    startupDelayMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(rounds >= 1, `expected at least one round, got ${rounds}`);
  watcher();
  disposed = true;
  const afterDispose = rounds;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(rounds, afterDispose, 'a disposed watcher must not run again');
  assert.equal(disposed, true);
});
