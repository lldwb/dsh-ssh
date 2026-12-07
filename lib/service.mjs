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

import {
  assertProfileName,
  findProfile,
  listProfiles,
  readStore,
  removeProfile,
  renameProfile,
  serversFilePath,
  upsertProfile,
  writeStore,
} from './profiles.mjs';
import { execCommand, detectPlatform, isConnectionError, targetOf, JobManager, SshPool } from './ssh.mjs';
import { unknownServerMessage } from './diagnostics.mjs';
import { windowsTestProbeScript } from './windows.mjs';
import { createSecretStore } from './secrets.mjs';

/**
 * Create the shared service.
 *
 * @param {{
 *   ctx: any,
 *   dshHome: string,
 *   options: () => { defaultHost: string, maxOutputBytes: number, connectTimeoutMs: number },
 * }} spec - the environment.
 * @returns {Record<string, any>} the service methods.
 */
export function createSshService(spec) {
  const { ctx, dshHome, options } = spec;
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
   * The projection both surfaces see. Never contains a secret.
   *
   * @param {Record<string, any>} profile - the stored profile.
   * @returns {Promise<Record<string, any>>} the view.
   */
  async function view(profile) {
    return {
      name: String(profile.name),
      host: String(profile.host),
      port: Number(profile.port),
      user: String(profile.user),
      auth: String(profile.auth),
      privateKeyPath: typeof profile.privateKeyPath === 'string' ? profile.privateKeyPath : '',
      note: typeof profile.note === 'string' ? profile.note : '',
      defaultRemoteDir: typeof profile.defaultRemoteDir === 'string' ? profile.defaultRemoteDir : '',
      passwordConfigured: await passwordConfigured(profile),
      updatedAt: typeof profile.updatedAt === 'string' ? profile.updatedAt : '',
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
      const result = [];
      for (const profile of listProfiles(store)) result.push(await view(profile));
      return result;
    },

    /**
     * @param {string} name - profile name.
     * @returns {Promise<Record<string, any>>} the view.
     */
    async getServer(name) {
      return await view(requireProfile(assertProfileName(name)));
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
      const result = upsertProfile(store, input, () => new Date().toISOString());
      if (!result.created) throw new Error(`server ${JSON.stringify(String(input?.name))} already exists — use update instead of add`);
      writeStore(serversFilePath(dshHome), result.store);
      if (typeof input?.password === 'string' && input.password !== '') {
        if (result.profile.auth !== 'password') throw new Error('a password can only be stored for auth="password" servers');
        await secrets.set(String(result.profile.passwordRef), input.password);
      }
      if (typeof input?.passphrase === 'string' && input.passphrase !== '' && result.profile.auth === 'key') {
        await secrets.set(String(result.profile.passphraseRef), input.passphrase);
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
          ? upsertProfile(store, input, () => new Date().toISOString())
          : renameProfile(store, { ...input, renameTo }, () => new Date().toISOString());
      writeStore(serversFilePath(dshHome), result.store);
      if (result.renamed === true) {
        // The pool is keyed by profile name; the new name must not inherit the old
        // socket, and the old name must not keep one alive after the key is gone.
        await pool.disconnect(name);
      }
      if (typeof input?.password === 'string' && input.password !== '') {
        if (result.profile.auth !== 'password') throw new Error('a password can only be stored for auth="password" servers');
        await secrets.set(String(result.profile.passwordRef), input.password);
      }
      if (typeof input?.passphrase === 'string' && input.passphrase !== '' && result.profile.auth === 'key') {
        await secrets.set(String(result.profile.passphraseRef), input.passphrase);
      }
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
      await pool.disconnect(String(profile.name));
      return { removed: result.removed !== undefined, closed: true };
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
