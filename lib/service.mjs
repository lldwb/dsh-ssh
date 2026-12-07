/**
 * The Host-side operations behind both the tools and the settings page.
 *
 * ## Why a service layer
 *
 * The same five operations — list, add, update, remove, authenticate — are needed
 * twice: once from a tool call (the model) and once from the settings page (the
 * user). Implementing them twice would drift: the page would accept a field the
 * tool rejects, or one path would forget to persist. Both surfaces therefore go
 * through this module, which owns the store file, the secret store and the
 * connection pool.
 *
 * ## Reads are never cached
 *
 * `servers.json` is read on every operation. It is a few hundred bytes, and a
 * server added from the settings page must be visible to the very next tool call
 * in a running session. The only state kept here is the connection pool, which is
 * keyed by a fingerprint of the profile, so a changed profile reconnects.
 *
 * @module dsh-ssh/lib/service
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  assertProfileName,
  findProfile,
  listProfiles,
  moveProfile,
  readStore,
  removeProfile,
  renameProfile,
  serversFilePath,
  setPinned,
  setStarred,
  upsertProfile,
  writeStore,
} from './profiles.mjs';
import { execCommand, detectPlatform, isConnectionError, targetOf, JobManager, SshPool } from './ssh.mjs';
import { unknownServerMessage } from './diagnostics.mjs';
import { windowsTestProbeScript } from './windows.mjs';
import { createSecretStore } from './secrets.mjs';
import {
  failureDays,
  healthFilePath,
  isDeleteCandidate,
  readHealth,
  recordProbe,
  removedServersFilePath,
  resetStreak,
  writeHealth,
} from './stale.mjs';

/**
 * Create the shared service.
 *
 * @param {{
 *   ctx: any,
 *   dshHome: string,
 *   options: () => { defaultHost: string, maxOutputBytes: number, connectTimeoutMs: number, staleCheckHours: number, staleDeleteDays: number },
 *   deps?: { probe?: (profile: Record<string, any>) => Promise<void>, now?: () => number, logger?: any, startupDelayMs?: number },
 * }} spec - the environment. `deps` exists for tests: they inject a probe and a clock so no socket is ever opened.
 * @returns {Record<string, any>} the service methods.
 */
export function createSshService(spec) {
  const { ctx, dshHome, options } = spec;
  const deps = spec.deps ?? {};
  const logger = deps.logger ?? (ctx === null || typeof ctx !== 'object' ? undefined : ctx.logger);
  const nowMs = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const healthFile = healthFilePath(dshHome);
  const removedFile = removedServersFilePath(dshHome);
  const pool = new SshPool({
    connectTimeoutMs: options().connectTimeoutMs,
    hostKeyPolicy: options().hostKeyPolicy,
    knownHostsFile: options().knownHostsFile,
  });
  const secrets = createSecretStore(ctx, dshHome);
  const jobs = new JobManager();

  /**
   * Load the store, throwing a readable error when the file is corrupt.
   *
   * @returns {{ version: number, servers: Record<string, any> }} the store.
   * @throws {Error} when the file exists but cannot be parsed.
   */
  function requireStore() {
    const state = readStore(serversFilePath(dshHome));
    if (state.error !== '') throw new Error(state.error);
    return state.store;
  }

  /**
   * Whether a password is stored for one profile.
   *
   * @param {Record<string, any>} profile - the profile.
   * @returns {Promise<boolean>} true when a password is present.
   */
  async function passwordConfigured(profile) {
    if (profile.auth !== 'password') return false;
    const ref = String(profile.passwordRef ?? '');
    if (ref === '') return false;
    try {
      return await secrets.has(ref);
    } catch {
      return false;
    }
  }

  /**
   * Read the health book, or an empty one when it is missing/corrupt.
   *
   * Health is advisory: a corrupt file never makes a server unreadable, and while
   * it is corrupt the probe round only reports the error instead of overwriting it.
   *
   * @returns {{ health: { version: number, servers: Record<string, Record<string, any>> }, error: string }} the book.
   */
  function readHealthBook() {
    return readHealth(healthFile);
  }

  /**
   * Persist the health book (best effort: a failed write must not break probing).
   *
   * @param {{ version: number, servers: Record<string, Record<string, any>> }} health - the content.
   * @returns {boolean} true when it was written.
   */
  function writeHealthBook(health) {
    try {
      writeHealth(healthFile, health);
      return true;
    } catch (error) {
      logger?.warn?.(`dsh-ssh: could not write ${healthFile}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Open one fresh, authenticated connection as the health probe.
   *
   * Deliberately **not** `clientFor`: that path retries and can open a circuit
   * breaker, and neither belongs in a background check. A fresh connection (not
   * the pooled one) also makes the probe a real reachability test instead of
   * trusting a socket that may have been idle for hours. No remote command is run:
   * "连接不上" means "cannot establish an authenticated connection", so a server
   * whose shell is broken but whose SSH auth works still counts as reachable.
   *
   * @param {Record<string, any>} profile - the profile.
   * @returns {Promise<void>} resolves when the connection was established; throws otherwise.
   */
  async function probeConnection(profile) {
    if (typeof deps.probe === 'function') return await deps.probe(profile);
    pool.connectTimeoutMs = options().connectTimeoutMs;
    pool.hostKeyPolicy = options().hostKeyPolicy;
    if (typeof options().knownHostsFile === 'string' && options().knownHostsFile.length > 0) pool.knownHostsFile = options().knownHostsFile;
    const client = await pool.open(profile, secrets);
    try {
      client.end();
    } catch {
      // Closing a connection we just opened is best effort.
    }
  }

  /**
   * Archive a profile before an automatic removal.
   *
   * Appends one JSON line to `removed-servers.jsonl`. The file is append-only (no
   * rewrite, so a crash cannot lose older entries) and `0600`. It contains the
   * profile but never a password: the credential lives in the credential store.
   *
   * @param {Record<string, any>} profile - the removed profile.
   * @param {string} reason - why it was removed.
   * @returns {void}
   */
  function archiveRemovedProfile(profile, reason) {
    fs.mkdirSync(path.dirname(removedFile), { recursive: true, mode: 0o700 });
    const line = `${JSON.stringify({ removedAt: nowIso(), reason, profile })}\n`;
    fs.appendFileSync(removedFile, line, { encoding: 'utf8', mode: 0o600 });
  }

  /**
   * Clear one profile's failure streak (used when the evidence is invalidated).
   *
   * @param {string} name - profile name.
   * @returns {void}
   */
  function clearStreak(name) {
    const book = readHealthBook();
    if (book.error !== '') return;
    if (book.health.servers[name] === undefined) return;
    book.health.servers[name] = resetStreak(book.health.servers[name]);
    writeHealthBook(book.health);
  }

  /**
   * The projection both surfaces see. Never contains a secret.
   *
   * @param {Record<string, any>} profile - the stored profile.
   * @param {Record<string, any> | undefined} [healthEntry] - that profile's health entry, when known.
   * @returns {Promise<Record<string, any>>} the view.
   */
  async function view(profile, healthEntry) {
    const entry = healthEntry === null || healthEntry === undefined ? {} : healthEntry;
    const failureSince = typeof entry.failureSince === 'string' ? entry.failureSince : '';
    return {
      name: String(profile.name),
      host: String(profile.host),
      port: Number(profile.port),
      user: String(profile.user),
      auth: String(profile.auth),
      starred: profile.starred === true,
      pinned: profile.pinned === true,
      privateKeyPath: typeof profile.privateKeyPath === 'string' ? profile.privateKeyPath : '',
      note: typeof profile.note === 'string' ? profile.note : '',
      defaultRemoteDir: typeof profile.defaultRemoteDir === 'string' ? profile.defaultRemoteDir : '',
      passwordConfigured: await passwordConfigured(profile),
      updatedAt: typeof profile.updatedAt === 'string' ? profile.updatedAt : '',
      lastCheckAt: typeof entry.lastCheckedAt === 'string' ? entry.lastCheckedAt : '',
      lastOkAt: typeof entry.lastOkAt === 'string' ? entry.lastOkAt : '',
      failureSince,
      failureDays: failureSince === '' ? -1 : (failureDays(entry, nowIso()) ?? -1),
      lastError: typeof entry.lastError === 'string' ? entry.lastError : '',
    };
  }

  /**
   * Find one stored profile or throw.
   *
   * @param {string} name - the profile name.
   * @returns {Record<string, any>} the profile.
   * @throws {Error} when no such profile exists.
   */
  function requireProfile(name) {
    const store = requireStore();
    const profile = findProfile(store, name);
    if (profile === undefined) {
      const known = listProfiles(store)
        .map((entry) => String(entry.name))
        .join(', ');
      throw new Error(unknownServerMessage(name, listProfiles(store).map((entry) => String(entry.name))));
    }
    return profile;
  }

  /**
   * Resolve which profile a call means.
   *
   * @param {{ host?: string }} args - explicit host name, if any.
   * @returns {Record<string, any>} the profile.
   * @throws {Error} when the choice is ambiguous or missing.
   */
  function resolveProfile(args) {
    const explicit = typeof args?.host === 'string' ? args.host.trim() : '';
    const store = requireStore();
    if (explicit !== '') {
      const profile = findProfile(store, explicit);
      if (profile === undefined) {
        const known = listProfiles(store)
          .map((entry) => String(entry.name))
          .join(', ');
        throw new Error(unknownServerMessage(explicit, listProfiles(store).map((entry) => String(entry.name))));
      }
      return profile;
    }
    const servers = listProfiles(store);
    const configured = options().defaultHost;
    if (configured !== '') {
      const profile = findProfile(store, configured);
      if (profile !== undefined) return profile;
    }
    if (servers.length === 1) return servers[0];
    if (servers.length === 0) throw new Error('no servers yet — add one with ssh_host action="add" or from the plugin settings page');
    const known = servers.map((entry) => String(entry.name)).join(', ');
    throw new Error(`\`host\` is required because several servers exist: ${known}`);
  }

  /**
   * Get a ready client for a profile.
   *
   * The handshake timeout is refreshed from the live config on every call: it is a
   * volatile settings field, and a user who raises it because a link is slow
   * expects the next connection attempt to use it, not the next restart.
   *
   * @param {Record<string, any>} profile - the profile.
   * @returns {Promise<any>} the client.
   */
  /**
   * 同一主机的连续连接失败计数（用于熔断）。
   * @type {Map<string, { count: number, blockedUntil: number }>}
   */
  const connectFailures = new Map();

  /** 当前 options（含 0.4.0 的重试/熔断配置；缺省时给安全默认）。 */
  function networkOptions() {
    const current = options();
    return {
      retries: Number.isSafeInteger(current.retries) ? current.retries : 1,
      retryBackoffMs: Number.isSafeInteger(current.retryBackoffMs) ? current.retryBackoffMs : 400,
      threshold: Number.isSafeInteger(current.connectFailureThreshold) ? current.connectFailureThreshold : 3,
      cooldownMs: Number.isSafeInteger(current.connectCooldownMs) ? current.connectCooldownMs : 60000,
    };
  }

  /**
   * 取连接：连接级失败自动退避重试，连续失败到阈值后熔断一段时间。
   *
   * 为什么不重试命令失败：非零退出码是**远端命令**的结果，重试只会重复副作用。
   * @param {Record<string, any>} profile - 服务器档案。
   * @param {{ onHostKey?: (key: Buffer) => void }} [hooks] - 可选钩子，透传给连接池（抓主机键用）。
   * @returns {Promise<any>} 可用的 ssh2 Client。
   * @throws {Error} 连接失败或处于熔断期时，抛出可执行错误。
   */
  async function clientFor(profile, hooks = {}) {
    const { retries, retryBackoffMs, threshold, cooldownMs } = networkOptions();
    const name = String(profile.name);
    const state = connectFailures.get(name) ?? { count: 0, blockedUntil: 0 };
    const now = Date.now();
    if (state.blockedUntil > now) {
      const waitSec = Math.ceil((state.blockedUntil - now) / 1000);
      throw new Error(
        `dsh-ssh: 主机 \`${name}\` 连续 ${state.count} 次连接失败，已熔断 ${waitSec} 秒（避免空转重试）。`
        + '先确认网络与主机状态（ssh_host action="test" 或直接在本机 ping / 远程桌面），'
        + '恢复后再重试；不要在熔断期内反复调用。',
      );
    }

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      pool.connectTimeoutMs = options().connectTimeoutMs;
      // 主机键策略是 volatile 的：每次连接前刷新，改设置不必重启插件。
      pool.hostKeyPolicy = options().hostKeyPolicy;
      if (typeof options().knownHostsFile === 'string' && options().knownHostsFile.length > 0) {
        pool.knownHostsFile = options().knownHostsFile;
      }
      try {
        const client = await pool.acquire(profile, secrets, hooks);
        connectFailures.delete(name);
        return client;
      } catch (error) {
        lastError = error;
        if (!isConnectionError(error)) throw error;
        if (attempt < retries) {
          if (retryBackoffMs > 0) await new Promise((resolve) => setTimeout(resolve, retryBackoffMs));
          continue;
        }
      }
    }

    state.count += 1;
    if (state.count >= threshold) state.blockedUntil = Date.now() + cooldownMs;
    connectFailures.set(name, state);
    const tail = state.count >= threshold
      ? `已熔断 ${Math.round(cooldownMs / 1000)} 秒。先检查网络与主机状态，不要原地重试。`
      : `连续失败 ${state.count}/${threshold} 次。`;
    throw new Error(`dsh-ssh: 连接 \`${name}\` 失败（已重试 ${retries} 次）：${String(lastError?.message ?? lastError)}；${tail}`);
  }

  /**
   * Run one tool call with the connection pool marked busy.
   *
   * The idle recycler closes a pooled connection after five minutes without an
   * acquire. A single long operation (a multi-gigabyte transfer, a slow remote
   * command) never re-acquires, so without this lease the socket is destroyed in
   * the middle of the work. The counter is pool-wide on purpose: a tool call is
   * exactly the unit of work the recycler must not interrupt, and it is the one
   * boundary every tool shares.
   *
   * @template T
   * @param {() => Promise<T>} operation - the tool body.
   * @returns {Promise<T>} its result.
   */
  async function withOperation(operation) {
    pool.beginOperation();
    try {
      return await operation();
    } finally {
      pool.endOperation();
    }
  }

  return {
    /** @returns {Promise<Array<Record<string, any>>>} every server, sorted by name. */
    async listServers() {
      const store = requireStore();
      const health = readHealthBook().health;
      const result = [];
      for (const profile of listProfiles(store)) result.push(await view(/** @type {any} */ (profile), health.servers[String(profile.name)]));
      return result;
    },

    /**
     * @param {string} name - profile name.
     * @returns {Promise<Record<string, any>>} the view.
     */
    async getServer(name) {
      const profile = requireProfile(assertProfileName(name));
      return await view(profile, readHealthBook().health.servers[String(profile.name)]);
    },

    /**
     * Create one server.
     *
     * @param {Record<string, any>} input - profile fields.
     * @returns {Promise<Record<string, any>>} the created view.
     * @throws {Error} when the name already exists or a field is invalid.
     */
    async addServer(input) {
      if (typeof input?.renameTo === 'string' && input.renameTo.trim() !== '') {
        throw new Error('`renameTo` only applies when updating an existing server');
      }
      const store = requireStore();
      const result = upsertProfile(store, input, nowIso);
      if (!result.created) throw new Error(`server ${JSON.stringify(String(input?.name))} already exists — use update instead of add`);
      writeStore(serversFilePath(dshHome), result.store);
      if (typeof input?.password === 'string' && input.password !== '') {
        if (result.profile.auth !== 'password') throw new Error('a password can only be stored for auth="password" servers');
        await secrets.set(String(result.profile.passwordRef), input.password);
      }
      if (typeof input?.passphrase === 'string' && input.passphrase !== '' && result.profile.auth === 'key') {
        await secrets.set(String(result.profile.passphraseRef), input.passphrase);
      }
      // A fresh profile must never inherit a stale streak from a previous profile
      // that happened to use the same name (add-after-remove, or a leftover health
      // entry): its clock starts with its own first connection failure.
      const book = readHealthBook();
      if (book.error === '' && book.health.servers[String(result.profile.name)] !== undefined) {
        delete book.health.servers[String(result.profile.name)];
        writeHealthBook(book.health);
      }
      return await view(result.profile);
    },

    /**
     * Update one server's fields, optionally renaming it.
     *
     * @param {Record<string, any>} input - fields; `name` selects the profile, `renameTo` renames it.
     * @returns {Promise<Record<string, any>>} the updated view.
     * @throws {Error} when the profile does not exist or the new name is taken.
     */
    async updateServer(input) {
      const name = assertProfileName(input?.name);
      const store = requireStore();
      const existing = findProfile(store, name);
      if (existing === undefined) throw new Error(`there is no server named ${JSON.stringify(name)}`);
      const renameTo = typeof input?.renameTo === 'string' ? input.renameTo.trim() : '';
      const result =
        renameTo === '' || renameTo === name
          ? upsertProfile(store, input, nowIso)
          : renameProfile(store, { ...input, renameTo }, nowIso);
      writeStore(serversFilePath(dshHome), result.store);
      if (result.renamed === true) {
        // The pool is keyed by profile name; the new name must not inherit the old
        // socket, and the old name must not keep one alive after the key is gone.
        await pool.disconnect(name);
        // Health is keyed by name too: carry the entry over, so a rename does not
        // reset a failure streak (that would let a broken server dodge cleanup).
        const book = readHealthBook();
        if (book.error === '') {
          const entry = book.health.servers[name];
          delete book.health.servers[name];
          if (entry !== undefined) book.health.servers[String(result.profile.name)] = entry;
          writeHealthBook(book.health);
        }
      }
      if (typeof input?.password === 'string' && input.password !== '') {
        if (result.profile.auth !== 'password') throw new Error('a password can only be stored for auth="password" servers');
        await secrets.set(String(result.profile.passwordRef), input.password);
      }
      if (typeof input?.passphrase === 'string' && input.passphrase !== '' && result.profile.auth === 'key') {
        await secrets.set(String(result.profile.passphraseRef), input.passphrase);
      }
      // Changing *who/where* we connect to invalidates the old failure streak: the
      // new host/credentials have not failed yet. Without this, "fix the host on
      // day 29" would delete the profile on day 30 after a single failure.
      const identityChanged = ['host', 'port', 'user', 'auth', 'privateKeyPath'].some(
        (key) => String(result.profile[key] ?? '') !== String(existing[key] ?? ''),
      ) || (typeof input?.password === 'string' && input.password !== '') || (typeof input?.passphrase === 'string' && input.passphrase !== '');
      if (identityChanged) clearStreak(String(result.profile.name));
      return await view(result.profile);
    },

    /**
     * Delete one server.
     *
     * @param {string} name - profile name.
     * @returns {Promise<{ removed: boolean, closed: boolean }>} the outcome.
     */
    async removeServer(name) {
      const profile = requireProfile(name);
      const store = requireStore();
      const result = removeProfile(store, profile.name);
      writeStore(serversFilePath(dshHome), result.store);
      const book = readHealthBook();
      if (book.error === '') {
        delete book.health.servers[String(profile.name)];
        writeHealthBook(book.health);
      }
      await pool.disconnect(String(profile.name));
      return { removed: result.removed !== undefined, closed: true };
    },

    /**
     * Star or unstar one server.
     *
     * A starred server is the user's "keep this" mark: the periodic health probe
     * skips it and the stale cleanup never removes it.
     *
     * @param {string} name - profile name.
     * @param {boolean} starred - true to star, false to unstar.
     * @returns {Promise<Record<string, any>>} the updated view.
     */
    async starServer(name, starred) {
      const profileName = assertProfileName(name);
      const store = requireStore();
      const result = setStarred(store, profileName, starred, nowIso);
      writeStore(serversFilePath(dshHome), result.store);
      // A star toggle resets the streak: while starred there is no probing, so the
      // frozen `failureSince` is stale evidence. Unstarring must start a fresh clock
      // instead of deleting the server on the very next round.
      clearStreak(profileName);
      return await view(result.profile, readHealthBook().health.servers[String(profileName)]);
    },

    /**
     * Pin / unpin one server (pinned servers stay at the top of the list).
     *
     * @param {string} name - profile name.
     * @param {boolean} pinned - true to pin, false to unpin.
     * @returns {Promise<Record<string, any>>} the updated view.
     */
    async pinServer(name, pinned) {
      const profileName = assertProfileName(name);
      const store = requireStore();
      const result = setPinned(store, profileName, pinned, nowIso);
      writeStore(serversFilePath(dshHome), result.store);
      return await view(result.profile, readHealthBook().health.servers[String(profileName)]);
    },

    /**
     * Move one server one slot up or down inside its own (pinned / normal) group.
     *
     * @param {string} name - profile name.
     * @param {'up' | 'down'} direction - which way.
     * @returns {Promise<{ profile: Record<string, any>, moved: boolean }>} the result.
     */
    async moveServer(name, direction) {
      const profileName = assertProfileName(name);
      const store = requireStore();
      const result = moveProfile(store, profileName, direction, nowIso);
      writeStore(serversFilePath(dshHome), result.store);
      return { profile: await view(result.profile, readHealthBook().health.servers[String(profileName)]), moved: result.moved };
    },

    /**
     * Run one health round: probe every unstarred server, then remove the ones that
     * have been failing for `staleDeleteDays`.
     *
     * This is the whole background job; the scheduler only calls it on a timer. It
     * is safe to call by hand (the tests do), and it never throws: individual probe
     * failures are data, not errors.
     *
     * Two concurrency rules matter here, because a round can take minutes:
     *
     *  1. The health book written at the end is **re-read** first, and only entries
     *     for profiles that still exist are merged in. A rename or delete that
     *     happened during the round therefore keeps its effect instead of being
     *     overwritten by a stale snapshot (which would also reset a failure streak).
     *  2. The archive line is written **before** the profile is removed. If the
     *     backup cannot be written, the removal is skipped; there is never a
     *     deletion without a recoverable copy.
     *
     * @returns {Promise<{ checked: number, ok: number, failed: number, notCounted: number, removed: string[], skipped: number, healthError: string }>} the round summary.
     */
    async staleRound() {
      const current = options();
      const checkHours = Number(current.staleCheckHours);
      const deleteDays = Number(current.staleDeleteDays);
      const store = requireStore();
      const book = readHealthBook();
      const summary = { checked: 0, ok: 0, failed: 0, notCounted: 0, removed: /** @type {string[]} */ ([]), skipped: 0, healthError: book.error };
      if (!(checkHours > 0)) {
        summary.skipped = listProfiles(store).length;
        return summary;
      }

      /** @type {Array<Record<string, any>>} */
      const profiles = listProfiles(store).map((entry) => /** @type {any} */ (entry));
      /** @type {Map<string, Record<string, unknown>>} */
      const updates = new Map();
      for (const profile of profiles) {
        const name = String(profile.name);
        if (profile.starred === true) {
          summary.skipped += 1;
          continue;
        }
        const at = nowIso();
        let ok = false;
        let message = '';
        let countFailure = true;
        try {
          await probeConnection(profile);
          ok = true;
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
          // Only "could not reach / authenticate over the network" counts. A
          // missing password, an unreadable private key or a rejected host key is
          // a local/config problem: it must not advance the deletion clock, or a
          // profile the user never finished configuring would be deleted.
          countFailure = isConnectionError(error);
        }
        summary.checked += 1;
        if (ok) summary.ok += 1;
        else if (countFailure) summary.failed += 1;
        else summary.notCounted += 1;
        // Base the new entry on the round-start book; the merge below decides
        // whether this server still exists.
        updates.set(name, recordProbe(book.health.servers[name], { ok, at, error: message, countFailure }));
      }

      // Merge into a fresh book, dropping updates for profiles that disappeared
      // while the round was running.
      if (updates.size > 0 && book.error === '') {
        const fresh = readHealthBook();
        if (fresh.error === '') {
          let storeNow;
          try {
            storeNow = requireStore();
          } catch {
            storeNow = store;
          }
          for (const [name, entry] of updates) {
            if (findProfile(storeNow, name) === undefined) continue;
            fresh.health.servers[name] = entry;
          }
          writeHealthBook(fresh.health);
        }
      }

      // Deletion pass: only unstarred, only when a threshold is configured, and
      // only for a streak that is still running (isDeleteCandidate re-checks).
      if (Number.isFinite(deleteDays) && deleteDays >= 1) {
        for (const profile of profiles) {
          const name = String(profile.name);
          if (profile.starred === true) continue;
          // Re-read right before deciding: a star toggled during the round, or a
          // success recorded meanwhile, must win over the round-start snapshot.
          const latest = readHealthBook();
          if (latest.error !== '') break;
          const entry = latest.health.servers[name];
          if (!isDeleteCandidate(entry, nowIso(), deleteDays)) continue;
          try {
            const fresh = requireStore();
            const stillThere = findProfile(fresh, name);
            if (stillThere === undefined) continue;
            if (stillThere.starred === true) continue;
            // Backup first: a failed archive must abort the removal.
            archiveRemovedProfile(/** @type {any} */ (stillThere), `stale-${deleteDays}d: ${String(entry?.lastError ?? '')}`.trim());
            const removed = removeProfile(fresh, name);
            writeStore(serversFilePath(dshHome), removed.store);
            delete latest.health.servers[name];
            writeHealthBook(latest.health);
            await pool.disconnect(name).catch(() => undefined);
            summary.removed.push(name);
            logger?.warn?.(
              `dsh-ssh: 自动删除连续 ${deleteDays} 天无法连接的未标星服务器 \`${name}\`（档案已备份到 ${removedFile}）。`,
            );
          } catch (error) {
            logger?.warn?.(`dsh-ssh: 跳过 \`${name}\` 的自动删除：${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      return summary;
    },

    /**
     * Store (or replace) one server's password.
     *
     * @param {string} name - profile name.
     * @param {string} password - the secret.
     * @returns {Promise<Record<string, any>>} the view.
     */
    async setPassword(name, password) {
      if (typeof password !== 'string' || password === '') throw new Error('the password must not be empty');
      const profile = requireProfile(name);
      if (profile.auth !== 'password') throw new Error(`server ${JSON.stringify(profile.name)} uses key authentication and has no password`);
      await secrets.set(String(profile.passwordRef), password);
      await pool.disconnect(String(profile.name));
      return await view(profile);
    },

    /**
     * Store (or replace) a key passphrase.
     *
     * @param {string} name - profile name.
     * @param {string} passphrase - the secret.
     * @returns {Promise<Record<string, any>>} the view.
     */
    async setPassphrase(name, passphrase) {
      if (typeof passphrase !== 'string' || passphrase === '') throw new Error('the passphrase must not be empty');
      const profile = requireProfile(name);
      if (profile.auth !== 'key') throw new Error(`server ${JSON.stringify(profile.name)} does not use key authentication`);
      await secrets.set(String(profile.passphraseRef), passphrase);
      await pool.disconnect(String(profile.name));
      return await view(profile);
    },

    /**
     * Connect and report basic facts about a server.
     *
     * The probe is platform-specific: POSIX answers with `hostname`, `uname` and
     * `uptime`; Windows answers with the machine name, the OS version and uptime
     * from `Win32_OperatingSystem.LastBootUpTime` (`[Environment]::TickCount64`
     * does not exist in Windows PowerShell 5.1, so it is not used). The Windows
     * branch is what fixes the "probe command failed: 'uptime' is not recognized"
     * error a Windows server used to produce.
     *
     * @param {string} name - profile name.
     * @returns {Promise<Record<string, any>>} `{ hostname, platform, uptime, latencyMs }`.
     * @throws {Error} when the connection or the probe command fails.
     */
    async testServer(name) {
      const profile = requireProfile(name);
      const started = Date.now();
      const client = await clientFor(profile);
      const detected = await detectPlatform(client);
      const command =
        detected.kind === 'windows' ? windowsTestProbeScript() : 'hostname; uname -sr; uptime -p 2>/dev/null || uptime';
      const result = await execCommand(client, command, {
        timeoutMs: 30000,
        maxOutputBytes: 8192,
      });
      if (result.exitCode !== 0) {
        throw new Error(`connected to ${targetOf(profile)} but the probe command failed (exit ${String(result.exitCode)}): ${result.stderr.trim()}`);
      }
      const [hostname = '', platform = '', ...uptimeParts] = result.stdout.trim().split(/\r?\n/);
      return { hostname: hostname.trim(), platform: platform.trim(), uptime: uptimeParts.join(' ').trim(), latencyMs: Date.now() - started };
    },

    /** Resolve one profile by name, for the tools. */
    resolveProfile,
    /** Resolve a profile from tool arguments (explicit host, default, or the only server). */
    resolveProfileFromArgs: resolveProfile,
    /** Get a ready client. */
    clientFor,
    /** Run one tool call with the connection pool marked busy (no idle recycling). */
    withOperation,
    /** Shared connection pool (closed on plugin disposal). */
    pool,
    /** Secret store (credentials service or encrypted file). */
    secrets,
    /** Job manager. */
    jobs,
    /** Re-read a profile view. */
    view,
    /** The store file path, for diagnostics. */
    storeFile: serversFilePath(dshHome),
  };
}
