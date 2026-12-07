/**
 * Server profiles — the durable, secret-free description of "which server".
 *
 * ## Where this lives, and why it is not the Loader config
 *
 * A profile is created and edited *at runtime* (by a tool call, or by the
 * settings page), often many times in one session. Loader config is the wrong
 * home for that: it is a patch-layer document, `configEditor.edit()` writes it
 * through the Loader, and a per-host map inside it would have to be re-declared
 * in full on every write. So profiles live in one small JSON file under
 * `<DSH_HOME>/dsh-ssh/servers.json`, and the Loader config keeps only the few
 * genuinely static knobs (default host, timeouts, output cap).
 *
 * ## What is *not* in this file
 *
 * No password, no private key, no passphrase. A password lives in the dsh
 * credential store under a reference name (`passwordRef`); a private key lives in
 * a file the user controls, referenced by path. That split is what makes this
 * file safe to copy, back up, or show in a settings page.
 *
 * ## The reference name is stored, not derived
 *
 * Deriving `DSH_SSH_<NAME>_PASSWORD` on every read looks tidy and is a trap:
 * renaming a profile would silently orphan its stored password, and two names
 * that differ only in case or punctuation (`a-b` / `a_b`) would collide. The
 * reference is therefore generated once, at first creation, and persisted. Reads
 * fall back to the derived name only when a profile predates the field.
 *
 * @module dsh-ssh/lib/profiles
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** On-disk format version. Bumped only on an incompatible shape change. */
export const STORE_VERSION = 1;

/** A profile name: one path-safe, shell-safe, case-preserving token. */
export const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Prefix of every generated credential reference. */
export const CREDENTIAL_PREFIX = 'DSH_SSH_';

/** The two supported authentication kinds. */
export const AUTH_KINDS = ['password', 'key'];

/** Longest accepted host name / address. */
const MAX_HOST_LENGTH = 255;

/** Longest accepted user name. */
const MAX_USER_LENGTH = 128;

/** Longest accepted note. */
const MAX_NOTE_LENGTH = 2000;

/** Longest accepted remote directory. */
const MAX_DIR_LENGTH = 4096;

/**
 * Resolve the dsh home directory.
 *
 * The same order the shipped tooling uses: an explicit `DSH_HOME` wins, then
 * `~/.dsh`. The parameter exists so tests never touch the real home.
 *
 * @param {Record<string, string | undefined>} [env] - environment to read.
 * @returns {string} the resolved home directory.
 */
export function resolveDshHome(env = process.env) {
  const explicit = typeof env?.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : undefined;
  return explicit === undefined ? path.join(os.homedir(), '.dsh') : path.resolve(explicit);
}

/**
 * Where the profile store lives inside a dsh home.
 *
 * @param {string} dshHome - the resolved dsh home.
 * @returns {string} absolute path of `servers.json`.
 */
export function serversFilePath(dshHome) {
  return path.join(dshHome, 'dsh-ssh', 'servers.json');
}

/**
 * The reference name a fresh password should use for a profile name.
 *
 * Only used when a profile is created; the result is persisted, see the module
 * note. Collisions are possible in principle (`a-b` and `a_b`) and handled by the
 * stored field, not by this function.
 *
 * @param {string} name - a validated profile name.
 * @returns {string} an upper-case credential reference name.
 */
export function credentialRefFor(name) {
  return `${CREDENTIAL_PREFIX}${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PASSWORD`;
}

/**
 * The reference name a fresh key passphrase should use.
 *
 * @param {string} name - a validated profile name.
 * @returns {string} an upper-case credential reference name.
 */
export function passphraseRefFor(name) {
  return `${CREDENTIAL_PREFIX}${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_PASSPHRASE`;
}

/**
 * Reject a string that must not contain control characters.
 *
 * Newlines and NULs are the two that turn into argument injection once a value
 * reaches a shell or an SFTP path, so they are refused rather than escaped.
 *
 * @param {unknown} value - candidate.
 * @param {string} label - field name for the error message.
 * @param {number} max - maximum accepted length.
 * @returns {string} the trimmed value.
 * @throws {Error} when the value is not a usable string.
 */
function requireClean(value, label, max) {
  if (typeof value !== 'string') throw new Error(`dsh-ssh: \`${label}\` must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') throw new Error(`dsh-ssh: \`${label}\` must not be empty`);
  if (trimmed.length > max) throw new Error(`dsh-ssh: \`${label}\` is longer than ${max} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new Error(`dsh-ssh: \`${label}\` must not contain control characters or newlines`);
  return trimmed;
}

/**
 * Validate and normalise a profile name.
 *
 * @param {unknown} value - candidate name.
 * @returns {string} the name.
 * @throws {Error} when the name is unusable.
 */
export function assertProfileName(value) {
  if (typeof value !== 'string' || value === '') throw new Error('dsh-ssh: `name` is required and must be a non-empty string');
  if (!SERVER_NAME.test(value)) {
    throw new Error(
      `dsh-ssh: invalid server name ${JSON.stringify(value)} — it must match ${String(SERVER_NAME)} ` +
        '(letters, digits, dot, underscore, dash; must start with a letter or digit; at most 64 characters)',
    );
  }
  return value;
}

/**
 * Normalise one profile declaration into the stored shape.
 *
 * `existing` supplies the fields an update is allowed to omit (name, timestamps,
 * reference names, auth kind). Anything the caller did pass is validated, so an
 * update can never smuggle a half-written profile into the store.
 *
 * @param {Record<string, unknown>} input - the caller's fields.
 * @param {Record<string, unknown> | undefined} existing - the profile being replaced, if any.
 * @param {() => string} now - timestamp source (injectable for tests).
 * @returns {Record<string, unknown>} the complete stored profile.
 * @throws {Error} on invalid input.
 */
export function normalizeProfile(input, existing, now) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('dsh-ssh: a profile must be an object');
  }

  const name = assertProfileName(input.name ?? existing?.name);
  const host = requireClean(input.host ?? existing?.host, 'host', MAX_HOST_LENGTH);
  const user = requireClean(input.user ?? existing?.user, 'user', MAX_USER_LENGTH);

  const rawPort = input.port ?? existing?.port ?? 22;
  const port = typeof rawPort === 'number' ? rawPort : Number.parseInt(String(rawPort), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('dsh-ssh: `port` must be an integer between 1 and 65535');

  const auth = input.auth ?? existing?.auth ?? 'password';
  if (!AUTH_KINDS.includes(auth)) throw new Error(`dsh-ssh: \`auth\` must be one of ${AUTH_KINDS.join(', ')}`);

  // Starred servers are the ones the user wants kept: they are skipped by the
  // periodic health probe and never auto-removed. Absent means "not starred".
  const starred = input.starred === undefined ? existing?.starred === true : input.starred === true;

  // Pinned servers stay at the top of the settings list. `order` is the position
  // inside its group (pinned / normal); both are persisted so the list survives a
  // restart and can be reordered with the up/down buttons.
  const pinned = input.pinned === undefined ? existing?.pinned === true : input.pinned === true;
  const rawOrder = input.order === undefined ? existing?.order : input.order;
  const order = Number.isFinite(Number(rawOrder)) ? Number(rawOrder) : undefined;

  const note = input.note === undefined ? (existing?.note ?? '') : String(input.note);
  if (note.length > MAX_NOTE_LENGTH) throw new Error(`dsh-ssh: \`note\` is longer than ${MAX_NOTE_LENGTH} characters`);

  const defaultRemoteDir =
    input.defaultRemoteDir === undefined ? (existing?.defaultRemoteDir ?? '') : String(input.defaultRemoteDir).trim();
  if (defaultRemoteDir.length > MAX_DIR_LENGTH) throw new Error('dsh-ssh: `defaultRemoteDir` is too long');
  if (/[\u0000\r\n]/.test(defaultRemoteDir)) throw new Error('dsh-ssh: `defaultRemoteDir` must not contain newlines or NUL');

  /** @type {Record<string, unknown>} */
  const profile = {
    name,
    host,
    port,
    user,
    auth,
    starred,
    pinned,
    note,
    defaultRemoteDir,
    createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : now(),
    updatedAt: now(),
  };

  // Only persisted once assigned: a brand-new profile gets its order from
  // `upsertProfile` (one past the current maximum), so the field is optional for
  // stores written before ordering existed.
  if (order !== undefined) profile.order = order;

  if (auth === 'password') {
    // The reference is generated once and carried over on update: see the module
    // note about renames and collisions.
    profile.passwordRef =
      typeof existing?.passwordRef === 'string' && existing.passwordRef !== ''
        ? existing.passwordRef
        : typeof input.passwordRef === 'string' && input.passwordRef !== ''
          ? input.passwordRef
          : credentialRefFor(name);
  } else {
    profile.privateKeyPath = requireClean(input.privateKeyPath ?? existing?.privateKeyPath, 'privateKeyPath', MAX_DIR_LENGTH);
    const passphraseExplicit = input.passphraseRef;
    profile.passphraseRef =
      typeof passphraseExplicit === 'string' && passphraseExplicit !== ''
        ? passphraseExplicit
        : typeof existing?.passphraseRef === 'string' && existing.passphraseRef !== ''
          ? existing.passphraseRef
          : passphraseRefFor(name);
  }

  return profile;
}

/**
 * An empty store.
 *
 * @returns {{ version: number, servers: Record<string, unknown> }} the store.
 */
export function emptyStore() {
  return { version: STORE_VERSION, servers: {} };
}

/**
 * Read the store, tolerating every "not there yet" case.
 *
 * A missing file is an empty store. A corrupt file is reported as data (with the
 * parse error) rather than thrown, because a plugin that refuses to activate
 * cannot show the user what is wrong. A corrupt file is never overwritten
 * silently: {@link writeStore} refuses while the read reported an error.
 *
 * @param {string} file - absolute path of `servers.json`.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, exists: boolean, error: string }} the state.
 */
export function readStore(file) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    return { store: emptyStore(), exists: false, error: code === 'ENOENT' ? '' : `could not read ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const parsed = JSON.parse(source);
    // `servers` must be a plain object: `[]` is an array, and treating it as an
    // empty store would silently accept a corrupt file instead of reporting it.
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      typeof parsed.servers !== 'object' ||
      parsed.servers === null ||
      Array.isArray(parsed.servers)
    ) {
      return { store: emptyStore(), exists: true, error: `${file} is not a dsh-ssh store (expected {"version":…,"servers":{…}})` };
    }
    /** @type {Record<string, unknown>} */
    const servers = {};
    for (const [key, value] of Object.entries(parsed.servers)) {
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.host === 'string') {
        servers[key] = value;
      }
    }
    return { store: { version: typeof parsed.version === 'number' ? parsed.version : STORE_VERSION, servers }, exists: true, error: '' };
  } catch (error) {
    return { store: emptyStore(), exists: true, error: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Write the store atomically.
 *
 * A temp file in the same directory plus `rename` means a crash mid-write leaves
 * the previous store intact rather than a truncated file. The directory is
 * created `0700` on POSIX: it is per-user state.
 *
 * @param {string} file - absolute path of `servers.json`.
 * @param {{ version: number, servers: Record<string, unknown> }} store - the content.
 * @returns {void}
 * @throws {Error} when the write fails.
 */
export function writeStore(file, store) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const document = { version: STORE_VERSION, servers: store.servers };
  fs.writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
}

/** Missing orders sort after every explicit order, then by name — stable and
 * deliberate: a legacy store keeps its previous (name-sorted) appearance until the
 * first move renumbers everything. */
const ORDER_MISSING = Number.POSITIVE_INFINITY;

/**
 * Sort profiles the way the settings page (and every list) should show them:
 * pinned first, then by persisted order, then by name.
 *
 * @param {Record<string, unknown>[]} profiles - profiles in any order.
 * @returns {Record<string, unknown>[]} a sorted copy.
 */
export function sortProfiles(profiles) {
  return [...profiles].sort((a, b) => {
    const pinnedA = a.pinned === true ? 0 : 1;
    const pinnedB = b.pinned === true ? 0 : 1;
    if (pinnedA !== pinnedB) return pinnedA - pinnedB;
    const orderA = Number.isFinite(Number(a.order)) ? Number(a.order) : ORDER_MISSING;
    const orderB = Number.isFinite(Number(b.order)) ? Number(b.order) : ORDER_MISSING;
    if (orderA !== orderB) return orderA - orderB;
    return String(a.name).localeCompare(String(b.name));
  });
}

/**
 * List profiles in display order (pinned first, then persisted order, then name).
 *
 * @param {{ servers: Record<string, unknown> }} store - the store.
 * @returns {Record<string, unknown>[]} profiles.
 */
export function listProfiles(store) {
  return sortProfiles(Object.values(store.servers));
}

/**
 * The order value a new profile should take: one past the current maximum.
 *
 * @param {{ servers: Record<string, unknown> }} store - the store.
 * @returns {number} the next order.
 */
export function nextOrder(store) {
  let max = -1;
  for (const entry of Object.values(store.servers)) {
    const value = Number(entry?.order);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max + 1;
}

/**
 * Find one profile by name.
 *
 * @param {{ servers: Record<string, unknown> }} store - the store.
 * @param {string} name - the profile name.
 * @returns {Record<string, unknown> | undefined} the profile.
 */
export function findProfile(store, name) {
  const entry = store.servers[name];
  return entry === undefined ? undefined : /** @type {Record<string, unknown>} */ (entry);
}

/**
 * Create or replace one profile in the store, returning a new store.
 *
 * @param {{ version: number, servers: Record<string, unknown> }} store - the current store.
 * @param {Record<string, unknown>} input - the caller's fields.
 * @param {() => string} now - timestamp source.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, profile: Record<string, unknown>, created: boolean }} the result.
 * @throws {Error} on invalid input.
 */
export function upsertProfile(store, input, now) {
  const existing = typeof input.name === 'string' ? findProfile(store, input.name) : undefined;
  const profile = normalizeProfile(input, existing, now);
  if (existing === undefined && profile.order === undefined) profile.order = nextOrder(store);
  const servers = { ...store.servers, [String(profile.name)]: profile };
  return { store: { version: STORE_VERSION, servers }, profile, created: existing === undefined };
}

/**
 * Rename one profile, keeping every other field it already has.
 *
 * The store is keyed by name, so a rename is a **key move**, not a field write.
 * The credential references (`passwordRef` / `passphraseRef`) are persisted fields
 * (see the module note), so the stored password/passphrase follows the profile
 * automatically; nothing has to be copied in the credential store. That is exactly
 * why those references are stored rather than derived from the name.
 *
 * `input` carries the target name in `renameTo` and is otherwise treated like an
 * update: omitted fields fall back to the existing profile, and any field that is
 * present is validated. Renaming to the current name is a plain update.
 *
 * @param {{ version: number, servers: Record<string, unknown> }} store - the current store.
 * @param {Record<string, unknown>} input - the caller's fields; `name` selects the profile and `renameTo` is the new name.
 * @param {() => string} now - timestamp source.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, profile: Record<string, unknown>, renamed: boolean, from: string }} the result.
 * @throws {Error} on invalid input, a missing source profile, or a taken target name.
 */
export function renameProfile(store, input, now) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('dsh-ssh: a profile must be an object');
  }
  const from = assertProfileName(input.name);
  const to = assertProfileName(input.renameTo);
  const existing = findProfile(store, from);
  if (existing === undefined) throw new Error(`dsh-ssh: there is no server named ${JSON.stringify(from)}`);

  if (to === from) {
    const result = upsertProfile(store, { ...input, name: from }, now);
    return { store: result.store, profile: result.profile, renamed: false, from };
  }
  if (findProfile(store, to) !== undefined) {
    throw new Error(`dsh-ssh: server ${JSON.stringify(to)} already exists — choose another name`);
  }

  const profile = normalizeProfile({ ...input, name: to }, existing, now);
  const servers = { ...store.servers };
  delete servers[from];
  servers[to] = profile;
  return { store: { version: STORE_VERSION, servers }, profile, renamed: true, from };
}

/**
 * Set or clear one profile's star, returning a new store.
 *
 * A starred server is skipped by the periodic health probe and is never removed
 * automatically — it is the user's "keep this one" mark.
 *
 * @param {{ version: number, servers: Record<string, unknown> }} store - the current store.
 * @param {string} name - the profile name.
 * @param {boolean} starred - the new value.
 * @param {() => string} now - timestamp source.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, profile: Record<string, unknown>, previous: boolean }} the result.
 * @throws {Error} when no such profile exists.
 */
export function setStarred(store, name, starred, now) {
  const profileName = assertProfileName(name);
  const existing = findProfile(store, profileName);
  if (existing === undefined) throw new Error(`dsh-ssh: there is no server named ${JSON.stringify(profileName)}`);
  const profile = { ...existing, starred: starred === true, updatedAt: now() };
  return { store: { version: STORE_VERSION, servers: { ...store.servers, [profileName]: profile } }, profile, previous: existing.starred === true };
}

/**
 * Pin or unpin one profile.
 *
 * Pinned profiles sort above every normal one. Pinning puts it at the top of the
 * pinned group; unpinning appends it to the end of the normal group (its old slot
 * is not remembered — that would need a second position field for one rare action).
 *
 * @param {{ version: number, servers: Record<string, unknown> }} store - the current store.
 * @param {string} name - the profile name.
 * @param {boolean} pinned - the new value.
 * @param {() => string} now - timestamp source.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, profile: Record<string, unknown>, changed: boolean }} the result.
 * @throws {Error} when no such profile exists.
 */
export function setPinned(store, name, pinned, now) {
  const profileName = assertProfileName(name);
  const existing = findProfile(store, profileName);
  if (existing === undefined) throw new Error(`dsh-ssh: there is no server named ${JSON.stringify(profileName)}`);
  const next = pinned === true;
  if ((existing.pinned === true) === next) return { store, profile: existing, changed: false };

  const orders = Object.values(store.servers)
    .filter((entry) => entry !== existing && (entry.pinned === true) === next)
    .map((entry) => Number(entry.order))
    .filter((value) => Number.isFinite(value));
  const order = next
    ? (orders.length > 0 ? Math.min(...orders) - 1 : (Number.isFinite(Number(existing.order)) ? Number(existing.order) : nextOrder(store)))
    : (orders.length > 0 ? Math.max(...orders) + 1 : nextOrder(store));

  const profile = { ...existing, pinned: next, order, updatedAt: now() };
  return { store: { version: STORE_VERSION, servers: { ...store.servers, [profileName]: profile } }, profile, changed: true };
}

/**
 * Move one profile one slot up or down inside its own group.
 *
 * Pinned and normal profiles are separate groups: moving never crosses the pin
 * boundary (use the pin toggle for that), so "up" on the first normal profile is a
 * no-op instead of silently pinning it.
 *
 * The whole group is renumbered to 0..n-1 on every successful move, so the result
 * is deterministic even for stores whose `order` fields predate this feature.
 *
 * @param {{ version: number, servers: Record<string, unknown> }} store - the current store.
 * @param {string} name - the profile name.
 * @param {'up' | 'down'} direction - which way to move.
 * @param {() => string} now - timestamp source.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, profile: Record<string, unknown>, moved: boolean }} the result.
 * @throws {Error} when the profile does not exist or the direction is invalid.
 */
export function moveProfile(store, name, direction, now) {
  const profileName = assertProfileName(name);
  if (direction !== 'up' && direction !== 'down') throw new Error('dsh-ssh: `direction` must be "up" or "down"');
  const existing = findProfile(store, profileName);
  if (existing === undefined) throw new Error(`dsh-ssh: there is no server named ${JSON.stringify(profileName)}`);

  const sorted = listProfiles(store).map((entry) => /** @type {Record<string, unknown>} */ (entry));
  const index = sorted.findIndex((entry) => String(entry.name) === profileName);
  const neighbourIndex = direction === 'up' ? index - 1 : index + 1;
  const neighbour = sorted[neighbourIndex];
  if (index < 0 || neighbour === undefined || (neighbour.pinned === true) !== (existing.pinned === true)) {
    return { store, profile: existing, moved: false };
  }

  // Canonical order: renumber the group 0..n-1 with the two swapped entries.
  const group = sorted.filter((entry) => (entry.pinned === true) === (existing.pinned === true));
  const groupIndex = group.findIndex((entry) => String(entry.name) === profileName);
  const otherIndex = direction === 'up' ? groupIndex - 1 : groupIndex + 1;
  const swapped = [...group];
  [swapped[groupIndex], swapped[otherIndex]] = [swapped[otherIndex], swapped[groupIndex]];

  const servers = { ...store.servers };
  let movedProfile = existing;
  const stamp = now();
  const touched = new Set([profileName, String(neighbour.name)]);
  swapped.forEach((entry, position) => {
    const entryName = String(entry.name);
    const updated = {
      ...entry,
      order: position,
      // Only the two swapped entries are "changed"; the rest are renumbered
      // silently so their timestamps keep meaning "last edit by the user".
      updatedAt: touched.has(entryName) ? stamp : entry.updatedAt,
    };
    servers[entryName] = updated;
    if (entryName === profileName) movedProfile = updated;
  });
  return { store: { version: STORE_VERSION, servers }, profile: movedProfile, moved: true };
}

/**
 * Remove one profile, returning a new store.
 *
 * @param {{ version: number, servers: Record<string, unknown> }} store - the current store.
 * @param {string} name - the profile name.
 * @returns {{ store: { version: number, servers: Record<string, unknown> }, removed: Record<string, unknown> | undefined }} the result.
 */
export function removeProfile(store, name) {
  const name_ = assertProfileName(name);
  const removed = findProfile(store, name_);
  const servers = { ...store.servers };
  delete servers[name_];
  return { store: { version: STORE_VERSION, servers }, removed };
}
