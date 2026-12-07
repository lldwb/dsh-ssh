/**
 * Server health bookkeeping and the "stale unstarred server" rules.
 *
 * ## Why a separate file from `servers.json`
 *
 * `servers.json` is the user's description of their servers — it is edited by the
 * settings page and by tools, and every edit is a read-modify-write. The health
 * file changes on a timer (every `staleCheckHours`), on every server. Keeping it
 * separate means a probe round can never race a user edit into a lost profile, and
 * "what the user declared" stays readable on its own.
 *
 * ## What the clock means
 *
 * `failureSince` is set by the **first failed probe after the last successful
 * one** and cleared on the next success. That is the only interpretation that
 * makes "连续 n 天连不上" stable: a server that flaps succeeds eventually and
 * restarts the clock, while a server that is truly gone keeps the original start
 * time. A server that has never been probed (or whose checks are disabled) has no
 * `failureSince`, so it is never a candidate for deletion.
 *
 * @module dsh-ssh/lib/stale
 */

import fs from 'node:fs';
import path from 'node:path';

/** On-disk format version of `health.json`. */
export const HEALTH_VERSION = 1;

/** Default hours between probe rounds. */
export const DEFAULT_CHECK_HOURS = 6;

/** Largest accepted probe interval, in hours (one week). */
export const MAX_CHECK_HOURS = 168;

/** Default number of failing days before an unstarred server is removed. */
export const DEFAULT_DELETE_DAYS = 30;

/** Largest accepted deletion threshold, in days. */
export const MAX_DELETE_DAYS = 365;

/** When checks are disabled, how often the scheduler re-reads the config (10 min). */
export const CONFIG_POLL_MS = 10 * 60 * 1000;

/** Longest error string kept in the health file. */
const MAX_ERROR_LENGTH = 300;

/**
 * Where the health file lives.
 *
 * @param {string} dshHome - the resolved dsh home.
 * @returns {string} absolute path of `health.json`.
 */
export function healthFilePath(dshHome) {
  return path.join(dshHome, 'dsh-ssh', 'health.json');
}

/**
 * Where removed profiles are archived before an automatic deletion.
 *
 * One JSON document per line: `{ removedAt, reason, profile }`. The credential
 * itself is not in it (same rule as `servers.json`), but re-adding the same name
 * finds the stored password again, so a removed profile is fully recoverable by
 * re-adding it with the archived fields.
 *
 * @param {string} dshHome - the resolved dsh home.
 * @returns {string} absolute path of `removed-servers.jsonl`.
 */
export function removedServersFilePath(dshHome) {
  return path.join(dshHome, 'dsh-ssh', 'removed-servers.jsonl');
}

/** @returns {{ version: number, servers: Record<string, Record<string, unknown>> }} an empty health book. */
export function emptyHealth() {
  return { version: HEALTH_VERSION, servers: {} };
}

/**
 * Read the health file, tolerating "not there yet" and corruption.
 *
 * A corrupt file is reported as data (with the error) instead of thrown: health is
 * advisory, and a broken probe book must not stop the plugin from working. A
 * corrupt file is never overwritten (the caller skips writes while `error !== ''`).
 *
 * @param {string} file - absolute path of `health.json`.
 * @returns {{ health: { version: number, servers: Record<string, Record<string, unknown>> }, exists: boolean, error: string }} the state.
 */
export function readHealth(file) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    return { health: emptyHealth(), exists: false, error: code === 'ENOENT' ? '' : `could not read ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const parsed = JSON.parse(source);
    if (parsed === null || typeof parsed !== 'object' || parsed.servers === null || typeof parsed.servers !== 'object' || Array.isArray(parsed.servers)) {
      return { health: emptyHealth(), exists: true, error: `${file} is not a dsh-ssh health book (expected {"version":…,"servers":{…}})` };
    }
    /** @type {Record<string, Record<string, unknown>>} */
    const servers = {};
    for (const [key, value] of Object.entries(parsed.servers)) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) servers[key] = /** @type {Record<string, unknown>} */ (value);
    }
    return { health: { version: typeof parsed.version === 'number' ? parsed.version : HEALTH_VERSION, servers }, exists: true, error: '' };
  } catch (error) {
    return { health: emptyHealth(), exists: true, error: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Write the health file atomically.
 *
 * @param {string} file - absolute path of `health.json`.
 * @param {{ version: number, servers: Record<string, Record<string, unknown>> }} health - the content.
 * @returns {void}
 * @throws {Error} when the write fails.
 */
export function writeHealth(file, health) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ version: HEALTH_VERSION, servers: health.servers }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Shorten an error for storage, so one huge stack cannot bloat the health file. */
function clipError(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length <= MAX_ERROR_LENGTH ? value : `${value.slice(0, MAX_ERROR_LENGTH - 1)}…`;
}

/**
 * Fold one probe result into a health entry (pure).
 *
 * Three outcomes, because "not reachable" and "not checkable" must not be
 * conflated: a missing password, an unreadable private key or a host-key rejection
 * is a **local/config** problem, not evidence that the server is gone. Only a
 * connection-level failure (`countFailure: true`) starts or advances the streak;
 * a non-counted failure still records the message for display but leaves the clock
 * alone (and never starts one).
 *
 * @param {Record<string, unknown> | undefined} entry - the previous entry.
 * @param {{ ok: boolean, at: string, error?: string, countFailure?: boolean }} probe - the probe result.
 * @returns {Record<string, unknown>} the next entry.
 */
export function recordProbe(entry, probe) {
  const previous = entry === null || entry === undefined ? {} : entry;
  const at = probe.at;
  if (probe.ok) {
    return { lastCheckedAt: at, lastOkAt: at, failureSince: '', lastError: '' };
  }
  const previousSince = typeof previous.failureSince === 'string' ? previous.failureSince : '';
  const countFailure = probe.countFailure !== false;
  const failureSince = countFailure ? (previousSince !== '' ? previousSince : at) : previousSince;
  return {
    lastCheckedAt: at,
    lastOkAt: typeof previous.lastOkAt === 'string' ? previous.lastOkAt : '',
    failureSince,
    lastError: clipError(probe.error),
  };
}

/**
 * Clear the failure streak but keep the rest of the record.
 *
 * Used when the evidence behind the streak is no longer about the same thing: a
 * star toggle (the user explicitly asked for the server to be kept / re-checked)
 * or a change to the connection identity (host/port/user/auth/key).
 *
 * @param {Record<string, unknown> | undefined} entry - the previous entry.
 * @returns {Record<string, unknown>} the entry without `failureSince`.
 */
export function resetStreak(entry) {
  const previous = entry === null || entry === undefined ? {} : entry;
  return { ...previous, failureSince: '' };
}

/**
 * Parse an ISO timestamp, returning null for anything unusable.
 *
 * @param {unknown} value - candidate.
 * @returns {number | null} epoch milliseconds.
 */
export function parseTime(value) {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * How many whole days a server has been in its current failure streak.
 *
 * @param {Record<string, unknown> | undefined} entry - the health entry.
 * @param {string} now - ISO timestamp of "now".
 * @returns {number | null} whole days, or null when it is not failing / unknown.
 */
export function failureDays(entry, now) {
  if (entry === null || entry === undefined) return null;
  const since = parseTime(entry.failureSince);
  const at = parseTime(now);
  if (since === null || at === null || at < since) return null;
  return Math.floor((at - since) / (24 * 60 * 60 * 1000));
}

/**
 * Whether an unstarred server may be removed now (pure).
 *
 * Rules:
 *  - `deleteDays` must be >= 1 (0 means "record only, never delete");
 *  - the entry must currently be failing (`failureSince` set);
 *  - no success may exist at/after `failureSince` (belt and braces: the entry is
 *    written that way, but a hand-edited file must not cause a deletion);
 *  - the streak must have lasted at least `deleteDays` whole days.
 *
 * @param {Record<string, unknown> | undefined} entry - the health entry.
 * @param {string} now - ISO timestamp of "now".
 * @param {number} deleteDays - configured threshold in days.
 * @returns {boolean} true when it is a deletion candidate.
 */
export function isDeleteCandidate(entry, now, deleteDays) {
  if (!Number.isFinite(deleteDays) || deleteDays < 1) return false;
  if (entry === null || entry === undefined) return false;
  const since = parseTime(entry.failureSince);
  const at = parseTime(now);
  if (since === null || at === null) return false;
  const lastOk = parseTime(entry.lastOkAt);
  if (lastOk !== null && lastOk >= since) return false;
  return at - since >= deleteDays * 24 * 60 * 60 * 1000;
}

/**
 * Delay until the next probe round (pure).
 *
 * `hours <= 0` disables probing; the caller still arms a short timer so that
 * re-enabling the setting in the settings page takes effect without a restart.
 *
 * @param {number} hours - configured `staleCheckHours`.
 * @returns {number} milliseconds until the next wake-up.
 */
export function nextRoundDelayMs(hours) {
  if (!Number.isFinite(hours) || hours <= 0) return CONFIG_POLL_MS;
  return Math.min(MAX_CHECK_HOURS, hours) * 60 * 60 * 1000;
}
