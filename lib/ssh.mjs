/**
 * The SSH layer: one pooled connection per server, plus the three operations the
 * tools actually need — run a command, move bytes, keep a long job alive.
 *
 * ## Why a pool
 *
 * A training session issues dozens of calls against one machine (`nvidia-smi`,
 * upload the dataset, start training, poll the log). Opening a TCP connection,
 * a key exchange and an authentication handshake for each one costs a second or
 * more over a WAN; the pool pays that once. A connection is reused while its
 * fingerprint (host/port/user/auth/mtime) still matches the profile, and is
 * dropped the moment the profile changes or the transport closes.
 *
 * ## Why jobs are shell scripts instead of `command &`
 *
 * `ssh host 'long-command &'` is a classic trap: the channel closes, the process
 * gets SIGHUP, and "it worked locally" does not reproduce over SSH. A job here is
 * a small script uploaded to `~/.dsh-ssh/jobs/<id>/`, started with
 * `setsid nohup`, with its own PID file and an exit-code file written by the
 * script itself. That makes `status` answerable from the filesystem alone — no
 * process table parsing, no `pgrep` matching on a command line.
 *
 * ## The one escaping rule
 *
 * User-supplied commands are written *into* a script file verbatim: a shell parses
 * it once, exactly like a terminal. Everything else that reaches a shell (paths,
 * ids) goes through {@link shellQuote}. Nothing is ever concatenated into a
 * command unquoted.
 *
 * @module dsh-ssh/lib/ssh
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { explainSsh2Failure } from './diagnostics.mjs';
import { algorithmOfKeyBlob, verdictForHostKey } from './hostkeys.mjs';

/** 本包的安装目录（用于区分源码目录与 profile 部署拷贝）。 */
const PACKAGE_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1')), '..');

/** profile 内的插件部署目录（`~/.dsh/profiles/<p>/plugins`）。 */
const PROFILE_PLUGINS_DIR = (() => {
  try {
    const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh');
    return path.join(home, 'profiles');
  } catch {
    return '';
  }
})();

import {
  WINDOWS_JOBS_ROOT,
  assertWindowsWireFits,
  buildWindowsJobScript,
  isWindowsPath,
  normalizeWindowsPath,
  parsePowerShellResult,
  psQuote,
  resolveWindowsRemotePath,
  windowsAlivePidsScript,
  windowsScriptBytes,
  windowsStopProcessScript,
  windowsTaskName,
  windowsTaskRegisterScript,
  windowsTaskRemoveScript,
  windowsTaskStateScript,
  windowsToSftpPath,
  wrapPowerShell,
} from './windows.mjs';

/** Cached `ssh2` module; `undefined` until the first attempt, `null` when it failed. */
let ssh2Module;

/**
 * Load `ssh2` lazily.
 *
 * A missing dependency must not stop the plugin from activating: the loader would
 * report `did not activate` and the user would have to read the desktop log to
 * find out that one `pnpm install` was missing. Lazy loading turns that into a
 * clear error from the first tool call instead.
 *
 * @returns {Promise<{ Client: any }>} the module.
 * @throws {Error} when the dependency is not installed.
 */
export async function loadSsh2() {
  if (ssh2Module !== undefined && ssh2Module !== null) return ssh2Module;
  try {
    ssh2Module = await import('ssh2');
    return ssh2Module;
  } catch (error) {
    ssh2Module = null;
    // 1.35.0：区分「源码目录」与「profile 里的部署拷贝」——真实事故里是后者
    // （部署拷贝的 node_modules 没跟过来），而旧提示让人去源码目录装，等于让他装错地方。
    throw new Error(explainSsh2Failure({
      error,
      packageDir: PACKAGE_DIR,
      profilePluginsDir: PROFILE_PLUGINS_DIR,
    }).message);
  }
}

/**
 * Quote one value for a POSIX shell.
 *
 * POSIX single quotes preserve everything except a single quote, which is closed,
 * escaped and reopened (`'\''`). That is the only interpolation needed.
 *
 * @param {unknown} value - the value to quote.
 * @returns {string} a single-quoted shell word.
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Remote root of every job's directory, relative to `$HOME`. */
export const JOBS_ROOT = '.dsh-ssh/jobs';

/** A job id: generated here, so the pattern can be strict. */
export const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Validate a job id before it becomes a path segment.
 *
 * @param {unknown} value - candidate.
 * @returns {string} the id.
 * @throws {Error} when the id could escape the jobs directory.
 */
export function assertJobId(value) {
  if (typeof value !== 'string' || !JOB_ID.test(value)) {
    throw new Error(`dsh-ssh: invalid job id ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Generate a job id from an optional label.
 *
 * @param {string} [label] - human-readable prefix.
 * @param {() => number} [now] - clock source.
 * @returns {string} the id.
 */
export function makeJobId(label, now = Date.now) {
  const stamp = new Date(now()).toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const random = Math.random().toString(36).slice(2, 8);
  const prefix = String(label ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `${prefix === '' ? 'job' : prefix}-${stamp}-${random}`;
}

/**
 * Build the content of a job's `run.sh`.
 *
 * The command is embedded verbatim inside a subshell so that:
 * - a `cd` or `exit` in the command cannot end the wrapper;
 * - the exit status is captured even when the command fails;
 * - stdout and stderr both land in the log.
 *
 * `$$` is the wrapper's own PID, written before the command starts so `status`
 * never has to guess.
 *
 * @param {{ command: string, cwd: string, logFile: string, pidFile: string, exitFile: string }} spec - the job layout (all remote paths may be relative to the job dir).
 * @returns {string} the script text.
 */
export function jobScript(spec) {
  const cwd = spec.cwd === '' ? '$HOME' : shellQuote(spec.cwd);
  return `#!/bin/bash
# Generated by dsh-ssh. Do not edit: rewritten on every start.
echo $$ > ${shellQuote(spec.pidFile)}
cd ${cwd} 2>/dev/null || cd "$HOME"
(
${spec.command}
) > ${shellQuote(spec.logFile)} 2>&1
code=$?
echo "$code" > ${shellQuote(spec.exitFile)}
`;
}

/**
 * Collapse a byte stream into a bounded string.
 *
 * Keeps the head of the output — the part that says what a command is doing and
 * where it failed — and reports how much was dropped, because a silently
 * truncated log is worse than an explicit refusal to show more.
 *
 * @param {Buffer[]} chunks - received chunks.
 * @param {number} maxBytes - the cap.
 * @returns {{ text: string, bytes: number, truncated: boolean }} the collected output.
 */
export function collectBounded(chunks, maxBytes) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const kept = [];
  let used = 0;
  for (const chunk of chunks) {
    if (used >= maxBytes) break;
    const room = maxBytes - used;
    if (chunk.length <= room) {
      kept.push(chunk);
      used += chunk.length;
    } else {
      kept.push(chunk.subarray(0, room));
      used = maxBytes;
      break;
    }
  }
  const text = Buffer.concat(kept).toString('utf8');
  return { text, bytes: total, truncated: total > used };
}

/**
 * Render a connection target for messages without leaking a secret.
 *
 * @param {{ user: string, host: string, port: number }} profile - the profile.
 * @returns {string} e.g. `root@10.0.0.1:22`.
 */
export function targetOf(profile) {
  return `${profile.user}@${profile.host}:${profile.port}`;
}

/**
 * A pooled set of SSH connections, keyed by profile name.
 */
export class SshPool {
  /**
   * @param {{ connectTimeoutMs?: number, idleTimeoutMs?: number, hostKeyPolicy?: string, knownHostsFile?: string }} [options] - pool options.
   */
  constructor(options = {}) {
    this.connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? Number(options.connectTimeoutMs) : 15000;
    // 主机键校验策略（0.3.0）：off / accept-new / strict，默认 accept-new（TOFU）。
    // 由 `clientFor()` 每次调用前从当前配置刷新，改设置不需要重启插件。
    this.hostKeyPolicy = typeof options.hostKeyPolicy === 'string' ? options.hostKeyPolicy : 'accept-new';
    // 与 OpenSSH 共用同一份 known_hosts，这样 `ssh_setup` 写进去的条目对插件自己同样生效，
    // 插件在 accept-new 下新学的键也能被本机 ssh/git/rsync 直接用。
    this.knownHostsFile = typeof options.knownHostsFile === 'string' && options.knownHostsFile.length > 0
      ? options.knownHostsFile
      : path.join(os.homedir(), '.ssh', 'known_hosts');
    // An idle socket holds a remote sshd session open. Five minutes covers a
    // caller that pauses to think between related calls and still releases the
    // session when a session ends. The deadline is measured from the last
    // acquire, never from the middle of a call: `operations` counts the tool
    // calls still running, and a timer that fires while one is in flight only
    // defers (see {@link scheduleIdleClose}). A single long transfer re-acquires
    // nothing, so without that counter it would be cut off at the deadline.
    this.idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) ? Number(options.idleTimeoutMs) : 5 * 60 * 1000;
    /** Tool calls currently using this pool; anything above zero suspends idle recycling. */
    this.operations = 0;
    /** @type {Map<string, { client: any, fingerprint: string, lastUsed: number, timer: NodeJS.Timeout | undefined }>} */
    this.entries = new Map();
  }

  /**
   * The fingerprint a connection must match to be reused.
   *
   * @param {Record<string, unknown>} profile - the profile.
   * @returns {string} the fingerprint.
   */
  static fingerprintOf(profile) {
    return [profile.host, profile.port, profile.user, profile.auth, profile.updatedAt ?? '', profile.privateKeyPath ?? ''].join('|');
  }

  /**
   * Get a live connection for one profile, opening one when needed.
   *
   * `hooks.onHostKey` 用于「抓主机键」这一种场景（`ssh_setup action=apply` 要把它写进
   * `known_hosts`，让本机 `git`/`rsync` 也能连）。它必须拿到**一次真实握手**，所以传了
   * 这个钩子时**绕过连接缓存**：缓存命中就没有握手，也就没有主机键可抓。
   *
   * @param {Record<string, any>} profile - the profile.
   * @param {{ resolve: (ref: string) => Promise<string | undefined> }} secrets - the secret store.
   * @param {{ onHostKey?: (key: Buffer) => void }} [hooks] - 可选钩子；传了 `onHostKey` 时新建连接。
   * @returns {Promise<any>} a ready `ssh2` Client.
   * @throws {Error} with an actionable message when the connection cannot be established.
   */
  async acquire(profile, secrets, hooks = {}) {
    const name = String(profile.name);
    const fingerprint = SshPool.fingerprintOf(profile);
    const wantsHostKey = typeof hooks?.onHostKey === 'function';
    const cached = this.entries.get(name);
    if (wantsHostKey !== true && cached !== undefined && cached.fingerprint === fingerprint) {
      cached.lastUsed = Date.now();
      // Re-arm the idle timer on every reuse: the deadline is "no call for N
      // minutes", not "N minutes after connect". Without this a long working
      // session would drop its connection mid-conversation every five minutes.
      cached.timer = this.scheduleIdleClose(name, cached);
      return cached.client;
    }
    if (cached !== undefined && wantsHostKey !== true) await this.disconnect(name);

    const client = await this.open(profile, secrets, hooks);
    if (wantsHostKey === true) {
      // 只为抓主机键而来的临时连接：不放进缓存，抓完由调用方关闭。
      return client;
    }
    const entry = { client, fingerprint, lastUsed: Date.now(), timer: undefined };
    entry.timer = this.scheduleIdleClose(name, entry);
    this.entries.set(name, entry);
    return client;
  }

  /**
   * Record that one tool call started using this pool.
   *
   * The idle recycler must not close a connection while a call is running: a
   * 2.39 GB upload holds no re-acquire for six minutes, so a five-minute idle
   * deadline would otherwise fire in the middle of the transfer and destroy it
   * (measured on 2026-12-03: the upload stopped at exactly 300 s, the transfer
   * never reported back, and the agent turn hung forever).
   */
  beginOperation() {
    this.operations += 1;
  }

  /**
   * Record that one tool call finished, and restart every idle deadline.
   *
   * Restarting (rather than only decrementing) keeps the promise of the idle
   * recycler: the socket is released `idleTimeoutMs` after the last *finished*
   * call, not `idleTimeoutMs` after the last acquire.
   */
  endOperation() {
    this.operations = Math.max(0, this.operations - 1);
    if (this.operations > 0) return;
    for (const [name, entry] of this.entries) this.scheduleIdleClose(name, entry);
  }

  /**
   * Schedule closing one idle connection.
   *
   * @param {string} name - profile name.
   * @param {{ timer: NodeJS.Timeout | undefined }} entry - the pool entry.
   * @returns {NodeJS.Timeout | undefined} the timer.
   */
  scheduleIdleClose(name, entry) {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    const idle = this.idleTimeoutMs;
    if (!Number.isFinite(idle) || idle <= 0) return undefined;
    const timer = setTimeout(() => {
      const current = this.entries.get(name);
      if (current === undefined || current.client !== entry.client) return;
      // A call is still running on this pool: keep the socket alive and check
      // again after another full idle window instead of killing the work.
      if (this.operations > 0) {
        entry.timer = this.scheduleIdleClose(name, entry);
        return;
      }
      void this.disconnect(name);
    }, idle);
    timer.unref?.();
    return timer;
  }

  /**
   * Open and authenticate one connection.
   *
   * @param {Record<string, any>} profile - the profile.
   * @param {{ resolve: (ref: string) => Promise<string | undefined> }} secrets - the secret store.
   * @param {{ onHostKey?: (key: Buffer) => void }} [hooks] - 可选钩子；`onHostKey` 收到服务器出示的主机键。
   * @returns {Promise<any>} a ready client.
   */
  async open(profile, secrets, hooks = {}) {
    const { Client } = await loadSsh2();
    /** @type {Record<string, unknown>} */
    const options = {
      host: profile.host,
      port: profile.port,
      username: profile.user,
      readyTimeout: this.connectTimeoutMs,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3,
    };

    // 主机键校验（0.3.0）。ssh2 在**不传 `hostVerifier` 时完全不校验**：服务器出示什么键都
    // 接受，中间人可静默接管连接。这里按 `hostKeyPolicy` 校验，与 OpenSSH 语义对齐：
    //   off        → 不校验（旧行为，仅在明确要求时使用）
    //   accept-new → 未知主机写进 known_hosts 后放行（TOFU）；已知主机键不同则拒绝
    //   strict     → 未知主机也拒绝
    // 拒绝原因先存在 `hostKeyRejection` 里：ssh2 只会抛出泛化的握手错误，我们要把
    // 「哪台机、出示了什么指纹、该怎么修」如实告诉调用方。
    let hostKeyRejection = '';
    const wantsCapture = typeof hooks?.onHostKey === 'function';
    const policy = String(this.hostKeyPolicy ?? 'accept-new');
    if (wantsCapture || policy !== 'off') {
      // known_hosts 很小（几十行），开连接前同步读一次即可；hostVerifier 必须是同步回调。
      let knownHostsText = '';
      try {
        knownHostsText = fs.readFileSync(this.knownHostsFile, 'utf8');
      } catch {
        knownHostsText = '';
      }
      options.hostVerifier = (key) => {
        if (!Buffer.isBuffer(key)) return false;
        if (wantsCapture) {
          try {
            hooks.onHostKey(key);
          } catch {
            // 抓取失败不能影响连接本身。
          }
        }
        if (policy === 'off') return true;
        const algorithm = algorithmOfKeyBlob(key);
        const base64 = key.toString('base64');
        const verdict = verdictForHostKey({
          text: knownHostsText,
          host: String(profile.host),
          port: Number(profile.port),
          algorithm,
          base64,
          policy,
        });
        if (verdict.action === 'reject') {
          hostKeyRejection = verdict.reason;
          return false;
        }
        if (verdict.action === 'add' && typeof verdict.text === 'string') {
          try {
            fs.mkdirSync(path.dirname(this.knownHostsFile), { recursive: true });
            fs.writeFileSync(this.knownHostsFile, verdict.text, 'utf8');
            knownHostsText = verdict.text;
          } catch {
            // 写不进去（只读 home、权限不足）时不阻断连接：下一次仍会按「未知主机」处理，
            // 但至少这次连得上，不会让用户完全无法工作。
          }
        }
        return true;
      };
    }

    if (profile.auth === 'key') {
      const keyPath = String(profile.privateKeyPath ?? '');
      let privateKey;
      try {
        privateKey = await fsp.readFile(keyPath, 'utf8');
      } catch (error) {
        throw new Error(
          `dsh-ssh: cannot read the private key ${JSON.stringify(keyPath)} for ${targetOf(profile)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      options.privateKey = privateKey;
      const passphrase = await secrets.resolve(String(profile.passphraseRef ?? ''));
      if (passphrase !== undefined && passphrase !== '') options.passphrase = passphrase;
    } else {
      const password = await secrets.resolve(String(profile.passwordRef ?? ''));
      if (password === undefined || password === '') {
        throw new Error(
          `dsh-ssh: no password stored for ${targetOf(profile)} (profile "${profile.name}", reference ${JSON.stringify(profile.passwordRef)}). ` +
            'Set it with ssh_host action="password" or from the plugin settings page.',
        );
      }
      options.password = password;
    }

    const client = new Client();
    // A `Client` 'error' event with no listener throws, and ssh2 can emit a
    // *second* error after the handshake promise's `once('error')` has consumed
    // the first: a socket error rejects the handshake, then the following socket
    // close makes ssh2's `onDone()` emit "Connection lost before handshake".
    // Nothing above this layer can catch that, so it took the whole host process
    // down (2026-12-03: a NAS connection reset during the handshake). Post-ready
    // transport errors are reported through the pool's close cleanup and each
    // call's channel, so this listener exists only to keep the process alive.
    client.on('error', () => {});

    /** Whether the transport closed at any point, including just after `ready`. */
    let closed = false;
    client.on('close', () => {
      closed = true;
      for (const [name, entry] of this.entries) {
        if (entry.client === client) {
          if (entry.timer !== undefined) clearTimeout(entry.timer);
          this.entries.delete(name);
        }
      }
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (error === undefined) resolve(undefined);
        else reject(error);
      };
      client.once('ready', () => finish(undefined));
      client.once('error', (error) => {
        // 主机键被拒时 ssh2 只会给一句泛化的握手失败，真正原因在 hostKeyRejection 里。
        if (hostKeyRejection !== '') {
          finish(new Error(`dsh-ssh: ${hostKeyRejection}`));
          return;
        }
        finish(new Error(`dsh-ssh: connection to ${targetOf(profile)} failed: ${describeSshError(error)}`));
      });
      client.once('close', () => {
        // A close before 'ready' means the handshake died.
        finish(new Error(`dsh-ssh: connection to ${targetOf(profile)} closed before it became ready`));
      });
      try {
        client.connect(/** @type {any} */ (options));
      } catch (error) {
        finish(new Error(`dsh-ssh: could not start a connection to ${targetOf(profile)}: ${error instanceof Error ? error.message : String(error)}`));
      }
    });

    if (closed) {
      // The server dropped the connection in the same tick it became ready; a
      // pooled entry for it would only fail the next call with "Client not ready".
      throw new Error(`dsh-ssh: connection to ${targetOf(profile)} closed immediately after it became ready`);
    }

    return client;
  }

  /**
   * Close one connection.
   *
   * @param {string} name - profile name.
   * @returns {Promise<void>} resolves once the entry is gone.
   */
  async disconnect(name) {
    const entry = this.entries.get(name);
    if (entry === undefined) return;
    this.entries.delete(name);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    try {
      entry.client.end();
    } catch {
      // End on a dead socket throws on some platforms; the entry is gone already.
    }
  }

  /**
   * Close every connection (plugin disposal).
   *
   * @returns {Promise<void>} resolves when all entries are closed.
   */
  async closeAll() {
    const names = [...this.entries.keys()];
    await Promise.all(names.map((name) => this.disconnect(name)));
  }
}

/**
 * Turn an ssh2 error into an actionable sentence.
 *
 * @param {unknown} error - the error.
 * @returns {string} the message.
 */
export function describeSshError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/All configured authentication methods failed/i.test(message)) {
    return 'authentication failed — check the user and the stored password/private key';
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return `host could not be resolved (${message})`;
  if (/ECONNREFUSED/i.test(message)) return 'connection refused — check the port and that sshd is listening';
  if (/ETIMEDOUT/i.test(message)) return 'connection timed out — check the address, port and firewall';
  if (/Cannot parse privateKey|bad passphrase|Encrypted private OpenSSH key/i.test(message)) {
    return `the private key could not be decrypted (${message})`;
  }
  if (/Timed out while waiting for handshake/i.test(message)) return 'the SSH handshake timed out';
  return message;
}

/**
 * 连接**建立/通道**层面的失败（可重试），与「命令本身跑失败」（不可重试）区分开。
 *
 * 现场（2026-12-01 鸡器官识别会话）：40 分钟内 19 次 `the SSH handshake timed out`、
 * 6 次 `could not open a command channel`、3 次 DNS 解析失败——这些都不是命令的错，
 * 每次都要模型重发一轮。分类后由 pool 层做一次退避重试与熔断。
 *
 * @param {unknown} error - 抛出的错误。
 * @returns {boolean} true = 连接级错误，可重试。
 */
export function isConnectionError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /handshake timed out|could not open a command channel|No response from server|Unable to exec|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|Client not ready|Not connected/i.test(message);
}

/** PowerShell 独有写法（Linux/macOS 的 bash 里必然报语法错）。 */
const POWERSHELL_ONLY = [
  /\bGet-[A-Za-z]+/u, // Get-CimInstance / Get-ChildItem / Get-Item …
  /\b(?:Select|Where|ForEach|Sort|Measure|Format)-(?:Object|Process|Command)\b/u,
  /\|\s*Format-(?:List|Table|Wide|Custom)\b/u,
  /\$env:[A-Za-z_]/u, // $env:VAR
  /\bNew-Item\b|\bRemove-Item\b|\bSet-Content\b|\bAdd-Content\b|\bOut-File\b/u,
  /\b(?:Test-Path|Join-Path|Split-Path|Resolve-Path)\b/u,
  /\[-not\]|\$PSVersionTable|\$LASTEXITCODE\b/u,
];

/** POSIX 独有写法（Windows 的 PowerShell 里必然报错）。 */
const POSIX_ONLY = [
  /^\s*#!\s*\/(?:usr\/)?bin\/(?:ba)?sh/mu,
  /\bsudo\s+-?[A-Za-z]/u,
  /\b(?:apt-get|apt|yum|dnf|apk|brew)\s+install\b/u,
  /\bchmod\s+[ugoa+\-=0-7]+/u,
  /\bexport\s+[A-Za-z_][A-Za-z0-9_]*=/u,
];

/**
 * The `kind` of a `detectPlatform` result, accepting either the result object or a
 * bare string.
 *
 * Why both: the first call sites of {@link detectShellMismatch} passed a plain
 * `'windows'`/`'linux'` string, then the platform probe was changed to return
 * `{ kind, family }` and the call sites were not updated. The function compared
 * the object with `'windows'`, so every PowerShell command sent to a Windows host
 * was rejected as "bash/sh" — a false positive that made `ssh_exec` unusable for
 * ordinary PowerShell. Accepting both shapes keeps the detector correct no matter
 * which form the caller has.
 *
 * @param {{ kind?: string } | string | null | undefined} platform - platform result or string.
 * @returns {string} `windows`, `posix`, or the raw string for an unknown shape.
 */
export function platformKind(platform) {
  if (typeof platform === 'string') return platform;
  if (platform !== null && typeof platform === 'object') {
    const kind = /** @type {{ kind?: unknown }} */ (platform).kind;
    if (typeof kind === 'string') return kind;
  }
  return '';
}

/**
 * 判断一条命令是否明显写错了目标平台的 shell。
 *
 * 现场（2026-12-01 鸡器官识别会话）：模型把 PowerShell 的 `Get-CimInstance` 发到
 * Linux 主机（`root@…compshare.cn`），bash 报 `syntax error near unexpected token`——
 * 一轮调用白费。这里在发送前给出确定性的、可执行的纠正，而不是让远端 shell 抛语法错。
 *
 * 只认**强信号**（平台独占语法）：宁可漏报（让远端自己报错），不可误报把正常命令拦住。
 *
 * @param {string} command - 用户给的命令。
 * @param {{ kind?: string } | string} platform - `detectPlatform` 的结果（`{kind, family}`）或平台字符串。
 * @returns {{ expected: string, found: string, hint: string } | null} 错配信息；没错配返回 null。
 */
export function detectShellMismatch(command, platform) {
  try {
    if (typeof command !== 'string' || command === '') return null;
    const kind = platformKind(platform);
    if (kind !== 'windows') {
      const hit = POWERSHELL_ONLY.find((pattern) => pattern.test(command));
      if (hit !== undefined) {
        return {
          expected: 'bash/sh（POSIX）',
          found: 'PowerShell',
          hint: '目标主机是 Linux/macOS，请改用 bash 等价写法（例如 Get-ChildItem → ls / find、'
            + 'Get-CimInstance → 读 /proc 或 dmidecode、$env:VAR → $VAR、Select-Object -First N → head -n N）。',
        };
      }
      return null;
    }
    const hit = POSIX_ONLY.find((pattern) => pattern.test(command));
    if (hit !== undefined) {
      return {
        expected: 'PowerShell（Windows）',
        found: 'bash/sh',
        hint: '目标主机是 Windows，请改用 PowerShell 等价写法（sudo → 以管理员身份、apt-get → winget/choco、'
          + 'export X=1 → $env:X="1"、chmod → 不需要）。',
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Run one command verbatim over a connection, collecting bounded output.
 *
 * Kept separate from {@link execCommand} so platform detection can ask a raw
 * question before any shell wrapping exists. No quoting and no `cwd` prefix is
 * applied here: the caller owns the exact command line.
 *
 * @param {any} client - a ready `ssh2` client.
 * @param {string} command - the exact command line to send.
 * @param {{ timeoutMs?: number, maxOutputBytes?: number, env?: Record<string, string> }} [options] - execution options.
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null, signal: string | null, timedOut: boolean, stdoutBytes: number, stderrBytes: number, stdoutTruncated: boolean, stderrTruncated: boolean, durationMs: number }>} the result.
 */
async function execRawCommand(client, command, options = {}) {
  const maxOutputBytes = Number.isFinite(options.maxOutputBytes) ? Number(options.maxOutputBytes) : 65536;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : 120000;
  const started = Date.now();
  const outChunks = [];
  const errChunks = [];
  let outBytes = 0;
  let errBytes = 0;
  let outKept = 0;
  let errKept = 0;
  let timedOut = false;

  return await new Promise((resolve, reject) => {
    /** @param {Record<string, string> | undefined} env - the environment. */
    const onExec = (error, stream) => {
      if (error !== undefined && error !== null) {
        reject(new Error(`dsh-ssh: could not open a command channel: ${describeSshError(error)}`));
        return;
      }
      let timer;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
      };
      stream.on('data', (chunk) => {
        outBytes += chunk.length;
        if (outKept < maxOutputBytes) {
          const room = maxOutputBytes - outKept;
          const piece = chunk.length <= room ? chunk : chunk.subarray(0, room);
          outChunks.push(piece);
          outKept += piece.length;
        }
      });
      stream.stderr.on('data', (chunk) => {
        errBytes += chunk.length;
        if (errKept < maxOutputBytes) {
          const room = maxOutputBytes - errKept;
          const piece = chunk.length <= room ? chunk : chunk.subarray(0, room);
          errChunks.push(piece);
          errKept += piece.length;
        }
      });
      stream.on('close', (code, signal) => {
        cleanup();
        resolve({
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          exitCode: typeof code === 'number' ? code : null,
          signal: typeof signal === 'string' ? signal : null,
          timedOut,
          stdoutBytes: outBytes,
          stderrBytes: errBytes,
          stdoutTruncated: outBytes > outKept,
          stderrTruncated: errBytes > errKept,
          durationMs: Date.now() - started,
        });
      });
      stream.on('error', (error) => {
        cleanup();
        reject(new Error(`dsh-ssh: command channel failed: ${describeSshError(error)}`));
      });
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          try {
            stream.close();
          } catch {
            // A stream that already closed is fine.
          }
        }, timeoutMs);
        timer.unref?.();
      }
    };

    try {
      if (options.env !== undefined && Object.keys(options.env).length > 0) client.exec(command, { env: options.env }, onExec);
      else client.exec(command, onExec);
    } catch (error) {
      reject(new Error(`dsh-ssh: could not execute over the connection: ${error instanceof Error ? error.message : String(error)}`));
    }
  });
}

/** Trim a diagnostic string for an error message. */
function preview(value, size = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= size ? text : `${text.slice(0, size)}…`;
}

/**
 * Detect the remote platform once per pooled connection.
 *
 * `uname -s` is the cheap POSIX test and the first question. A Windows host that
 * defaults to cmd.exe answers with "not recognized" and a non-zero exit; that is
 * the signal to ask PowerShell for the OS version. MINGW/MSYS/CYGWIN `uname`
 * output means "Windows with a bash default shell", which still needs the
 * Windows wrapper and Windows path model, so it maps to `windows` too.
 *
 * The result is cached on the client, so the one extra round trip happens once
 * per connection (the pool reuses the client). A failure is not cached: a
 * transient channel problem should be retried on the next call.
 *
 * @param {any} client - a ready `ssh2` client.
 * @returns {Promise<{ kind: 'posix' | 'windows', family: string }>} the platform.
 * @throws {Error} when neither probe answers.
 */
export async function detectPlatform(client) {
  const cached = client.__dshSshPlatform;
  if (cached !== undefined && cached !== null) return cached;

  const uname = await execRawCommand(client, 'uname -s', { timeoutMs: 15000, maxOutputBytes: 4096 });
  const name = uname.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (uname.exitCode === 0 && name !== '') {
    const platform = { kind: /^(MINGW|MSYS|CYGWIN)/i.test(name) ? 'windows' : 'posix', family: name };
    client.__dshSshPlatform = platform;
    return platform;
  }

  const probe = wrapPowerShell('[Console]::Out.Write([Environment]::OSVersion.VersionString)');
  const raw = await execRawCommand(client, probe.wire, { timeoutMs: 20000, maxOutputBytes: 4096 });
  const parsed = parsePowerShellResult(raw.stdout, { nonce: probe.nonce, transportExitCode: raw.exitCode });
  if (parsed.exitCode === 0 && /Windows/i.test(parsed.stdout)) {
    const platform = { kind: 'windows', family: parsed.stdout.trim() };
    client.__dshSshPlatform = platform;
    return platform;
  }

  throw new Error(
    'dsh-ssh: could not determine the remote platform: `uname -s` failed and PowerShell did not answer either. ' +
      'Windows remotes need Windows PowerShell 5.1+; POSIX remotes need a working `uname`. ' +
      `uname: ${uname.exitCode === null ? 'no exit code' : `exit ${uname.exitCode}`}${uname.stderr.trim() === '' ? '' : ` (${preview(uname.stderr)})`}; ` +
      `powershell: ${parsed.exitCode === null ? 'no exit code' : `exit ${parsed.exitCode}`}${parsed.stdout.trim() === '' ? '' : ` (${preview(parsed.stdout)})`}`,
  );
}

/**
 * Run one command through the Windows PowerShell wrapper.
 *
 * @param {any} client - a ready `ssh2` client.
 * @param {string} command - the command, written in PowerShell.
 * @param {{ timeoutMs?: number, maxOutputBytes?: number, env?: Record<string, string>, cwd?: string }} options - execution options.
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null, signal: string | null, timedOut: boolean, stdoutBytes: number, stderrBytes: number, stdoutTruncated: boolean, stderrTruncated: boolean, durationMs: number }>} the result.
 */
async function execWindowsCommand(client, command, options) {
  const cwd = typeof options.cwd === 'string' && options.cwd.trim() !== '' ? options.cwd.trim() : '';
  const wrapped = wrapPowerShell(command, { cwd, env: options.env });
  assertWindowsWireFits(wrapped, command);
  // The environment is already baked into the script; passing it to ssh2 again
  // would expose the same values twice (and in the SSH request itself).
  const { env: _env, ...rawOptions } = options;
  const raw = await execRawCommand(client, wrapped.wire, rawOptions);
  const parsed = parsePowerShellResult(raw.stdout, { nonce: wrapped.nonce, transportExitCode: raw.exitCode });
  return {
    ...raw,
    stdout: parsed.stdout,
    exitCode: parsed.exitCode,
    stdoutBytes: Math.max(0, raw.stdoutBytes - parsed.markerBytes),
  };
}

/**
 * Run one command over an acquired connection.
 *
 * On a POSIX remote the command is written for `sh`/`bash` and `cwd` is applied
 * with `cd '<dir>' &&` before it. On a Windows remote the command is written for
 * PowerShell: it goes through {@link wrapPowerShell} (UTF-8 output, base64 wire,
 * nonce exit-code marker) and `cwd` is applied with `Set-Location`.
 *
 * @param {any} client - a ready `ssh2` client.
 * @param {string} command - the command: POSIX shell syntax, or PowerShell on Windows.
 * @param {{ cwd?: string, timeoutMs?: number, maxOutputBytes?: number, env?: Record<string, string> }} [options] - execution options.
 * @returns {Promise<{ stdout: string, stderr: string, exitCode: number | null, signal: string | null, timedOut: boolean, stdoutBytes: number, stderrBytes: number, stdoutTruncated: boolean, stderrTruncated: boolean, durationMs: number }>} the result.
 */
export async function execCommand(client, command, options = {}) {
  const platform = await detectPlatform(client);
  if (platform.kind === 'windows') return await execWindowsCommand(client, command, options);
  const cwd = typeof options.cwd === 'string' && options.cwd.trim() !== '' ? options.cwd.trim() : '';
  const finalCommand = cwd === '' ? command : `cd ${shellQuote(cwd)} && ${command}`;
  return await execRawCommand(client, finalCommand, options);
}

/**
 * Open an SFTP session, run one operation and close it.
 *
 * SFTP channels are cheap; the TCP connection is what the pool keeps. Opening one
 * per transfer keeps a hung transfer from poisoning the shared connection.
 *
 * The operation is raced against a guard that rejects when the connection goes
 * away or the caller aborts. That is not cosmetic: ssh2's `fastPut`/`fastGet`
 * callbacks only fire once every queued request is answered, and a *local*
 * disconnect never feeds the channel an EOF, so a transfer cut off mid-flight
 * used to leave the returned promise pending forever — which hangs the whole
 * agent step (measured 2026-12-03 on a 2.39 GB upload: 40+ minutes with no tool
 * result and no way to answer the parent). The guard turns that into an ordinary
 * error result.
 *
 * @param {any} client - a ready `ssh2` client.
 * @param {(sftp: any) => Promise<any>} operation - the transfer.
 * @param {{ signal?: AbortSignal }} [options] - caller cancellation.
 * @returns {Promise<any>} the operation's value.
 */
export async function withSftp(client, operation, options = {}) {
  const { signal } = options;
  if (signal?.aborted === true) throw new Error('dsh-ssh: 操作已取消（SFTP 会话尚未打开）');
  const sftp = await new Promise((resolve, reject) => {
    client.sftp((error, session) => {
      if (error !== undefined && error !== null) reject(new Error(`dsh-ssh: could not open an SFTP session: ${describeSshError(error)}`));
      else resolve(session);
    });
  });
  let releaseGuard = () => {};
  try {
    const broken = new Promise((_resolve, reject) => {
      const fail = (error) => reject(error);
      const onClose = () => fail(new Error('dsh-ssh: SSH 连接在操作完成前断开（网络中断或连接被回收），本次传输不完整'));
      const onError = (error) => fail(new Error(`dsh-ssh: SSH 连接错误：${describeSshError(error)}`));
      const onAbort = () => fail(new Error('dsh-ssh: 操作已取消（超时或调用方中止），本次传输不完整'));
      client.once?.('close', onClose);
      client.once?.('error', onError);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      releaseGuard = () => {
        client.removeListener?.('close', onClose);
        client.removeListener?.('error', onError);
        signal?.removeEventListener?.('abort', onAbort);
      };
    });
    // The losing branch of the race must not surface as an unhandled rejection.
    broken.catch(() => {});
    const work = Promise.resolve().then(() => operation(sftp));
    work.catch(() => {});
    try {
      return await Promise.race([work, broken]);
    } catch (error) {
      // A broken connection leaves the channel unusable: destroy it so queued
      // requests are abandoned instead of trickling on in the background.
      try {
        sftp.destroy?.();
      } catch {
        // Already closed.
      }
      throw error;
    }
  } finally {
    releaseGuard();
    try {
      sftp.end();
    } catch {
      // Already closed.
    }
  }
}

/**
 * Convert one logical remote path to the SFTP server's spelling.
 *
 * Logical paths on a Windows remote are Windows-spelled (`C:\…`) because that is
 * what the shell receives and what a tool result shows; OpenSSH's SFTP server
 * addresses the same file as `/C:/…` (that is the shape `realpath('.')` returns).
 * POSIX paths pass through unchanged, and a path already in SFTP spelling is
 * idempotent.
 *
 * @param {unknown} value - a logical remote path.
 * @returns {unknown} the SFTP-spelled path.
 */
export function toSftpPath(value) {
  if (typeof value !== 'string') return value;
  if (/^[A-Za-z]:/.test(value)) return windowsToSftpPath(value);
  if (/^\/[A-Za-z]:/.test(value)) return value.replace(/\\/g, '/');
  return value;
}

/**
 * The parent of an SFTP-spelled path, or `''` for a root.
 *
 * @param {string} value - an SFTP path.
 * @returns {string} the parent.
 */
function sftpParentOf(value) {
  const trimmed = String(value).replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  if (index <= 0) return '';
  const parent = trimmed.slice(0, index);
  return /^\/[A-Za-z]:$/.test(parent) ? '' : parent;
}

/**
 * List a remote directory with lstat detail.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - absolute or home-relative path.
 * @returns {Promise<Array<{ name: string, isDirectory: boolean, size: number, longname: string }>>} entries.
 */
export async function readdir(sftp, target) {
  const remote = toSftpPath(target);
  const entries = await new Promise((resolve, reject) => {
    sftp.readdir(remote, (error, list) => {
      if (error !== undefined && error !== null) reject(new Error(`dsh-ssh: cannot list ${JSON.stringify(target)}: ${describeSshError(error)}`));
      else resolve(list);
    });
  });
  return entries.map((entry) => ({
    name: String(entry.filename),
    isDirectory: entry.attrs !== undefined && typeof entry.attrs.isDirectory === 'function' && entry.attrs.isDirectory(),
    size: entry.attrs !== undefined && typeof entry.attrs.size === 'number' ? entry.attrs.size : 0,
    longname: String(entry.longname ?? ''),
  }));
}

/**
 * Stat one remote path.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - the logical remote path.
 * @returns {Promise<any>} ssh2 attributes (`isDirectory()`, `size`, …).
 * @throws {Error} when the path cannot be read.
 */
export async function statRemote(sftp, target) {
  const remote = toSftpPath(target);
  return await new Promise((resolve, reject) => {
    sftp.stat(remote, (error, stats) => {
      if (error !== undefined && error !== null) reject(new Error(`dsh-ssh: cannot stat ${JSON.stringify(target)}: ${describeSshError(error)}`));
      else resolve(stats);
    });
  });
}

/**
 * Write one remote file (creating its parent directory if needed).
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - the logical remote path.
 * @param {string | Buffer} content - bytes or UTF-8 text.
 * @returns {Promise<void>} resolves once the stream closed.
 * @throws {Error} on a failed write.
 */
export async function writeRemoteFile(sftp, target, content) {
  const remote = toSftpPath(target);
  const parent = sftpParentOf(remote);
  if (parent !== '') await mkdirp(sftp, parent);
  await new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(remote);
    stream.on('close', resolve);
    stream.on('error', (error) => reject(new Error(`dsh-ssh: cannot write ${JSON.stringify(target)}: ${describeSshError(error)}`)));
    stream.end(content);
  });
}

/**
 * Drop an incomplete UTF-8 sequence from the end of a byte slice.
 *
 * A byte-range read may stop in the middle of a multi-byte character. Decoding
 * that slice and reporting its byte length as "consumed" makes the caller's next
 * offset drift off the character boundary and inserts U+FFFD into every chunk.
 * Trimming to the last complete character instead leaves the partial bytes to be
 * read by the next call: no loss, no drift, no replacement characters.
 *
 * This is only meaningful for UTF-8 text logs (the job manager's contract). A
 * truly invalid trailing byte is dropped rather than kept: the next call misses
 * that byte, which is preferable to an endless no-progress read.
 *
 * @param {Buffer} buffer - the bytes read.
 * @returns {Buffer} the bytes up to the last complete UTF-8 sequence.
 */
function trimIncompleteUtf8(buffer) {
  let cut = buffer.length;
  while (cut > 0 && (buffer[cut - 1] & 0xc0) === 0x80) cut -= 1;
  if (cut === 0) return buffer;
  const lead = buffer[cut - 1];
  let needed = 1;
  if (lead >= 0xf0) needed = 4;
  else if (lead >= 0xe0) needed = 3;
  else if (lead >= 0xc0) needed = 2;
  if (cut - 1 + needed <= buffer.length) return buffer;
  return buffer.subarray(0, cut - 1);
}

/**
 * Read a byte range of one remote file.
 *
 * Used by the Windows job manager, where byte offsets are the contract: reading
 * over SFTP keeps the bytes exact (no shell encoding, no `tail`/`wc` dependency).
 * The slice stops at a UTF-8 character boundary (see {@link trimIncompleteUtf8}),
 * and `bytes` is the number of bytes actually consumed — the caller must advance
 * `offset` by that, not by the decoded string's length.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - the logical remote path.
 * @param {{ offset?: number, maxBytes?: number }} [options] - range.
 * @returns {Promise<{ chunk: string, offset: number, totalBytes: number, bytes: number }>} the slice.
 * @throws {Error} when the file cannot be statted or read.
 */
export async function readRemoteRange(sftp, target, options = {}) {
  const offset = Number.isFinite(options.offset) && Number(options.offset) > 0 ? Math.floor(Number(options.offset)) : 0;
  const maxBytes = Number.isFinite(options.maxBytes) && Number(options.maxBytes) > 0 ? Math.floor(Number(options.maxBytes)) : 65536;
  const remote = toSftpPath(target);
  const attrs = await statRemote(sftp, target);
  const totalBytes = attrs !== null && attrs !== undefined && typeof attrs.size === 'number' ? attrs.size : 0;
  if (offset >= totalBytes) return { chunk: '', offset, totalBytes, bytes: 0 };
  const chunks = [];
  await new Promise((resolve, reject) => {
    const stream = sftp.createReadStream(remote, { start: offset, end: offset + maxBytes - 1 });
    stream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on('end', resolve);
    stream.on('error', (error) => reject(new Error(`dsh-ssh: cannot read ${JSON.stringify(target)}: ${describeSshError(error)}`)));
  });
  const buffer = trimIncompleteUtf8(Buffer.concat(chunks));
  return { chunk: buffer.toString('utf8'), offset, totalBytes, bytes: buffer.length };
}

/**
 * Read a small remote file as UTF-8 text.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - the logical remote path.
 * @param {{ maxBytes?: number }} [options] - byte cap.
 * @returns {Promise<string>} the file content.
 * @throws {Error} when the file cannot be read.
 */
export async function readRemoteText(sftp, target, options = {}) {
  const slice = await readRemoteRange(sftp, target, { maxBytes: Number.isFinite(options.maxBytes) ? Number(options.maxBytes) : 65536 });
  return slice.chunk;
}

/**
 * Create a remote directory and its parents.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - the directory path (absolute, or relative to home).
 * @returns {Promise<void>} resolves when the directory exists.
 */
export async function mkdirp(sftp, target) {
  const remote = toSftpPath(target);
  const isAbsolute = String(remote).startsWith('/');
  const parts = String(remote).split('/').filter((part) => part !== '');
  // Relative paths must stay relative: a leading `/` here would silently create
  // the same name at the filesystem root instead of under the SFTP session's
  // working directory.
  let current = isAbsolute ? '' : '.';
  for (const part of parts) {
    current = current === '.' ? part : `${current}/${part}`;
    const created = await new Promise((resolve) => {
      sftp.mkdir(current, (error) => resolve(error === undefined || error === null));
    });
    if (!created) {
      // Either it already exists, or it exists as a file — the next operation
      // reports the real problem.
      continue;
    }
  }
}

/**
 * Resolve one connection's home directory, cached on the client.
 *
 * SFTP does not expand `~`: the protocol hands the raw path to the server's
 * `sftp-server`, which treats it as the literal name of a directory under the
 * *current* working directory. A naive `mkdir -p '~/.dsh-ssh/jobs/x'` therefore
 * creates a directory literally named `~`. The only correct expansion is the
 * value the shell reports, so it is asked for once per connection.
 *
 * POSIX asks `$HOME`; Windows asks `[Environment]::GetFolderPath('UserProfile')`
 * and returns the Windows spelling (`C:\Users\…`) — every logical path the
 * plugin handles on a Windows remote is Windows-spelled and converted to
 * `/C:/…` only at the SFTP boundary.
 *
 * @param {any} client - a ready `ssh2` client.
 * @returns {Promise<string>} the absolute home directory, e.g. `/root` or `C:\Users\me`.
 * @throws {Error} when the probe fails.
 */
export async function resolveHome(client) {
  const cached = client.__dshSshHome;
  if (typeof cached === 'string' && cached !== '') return cached;
  const platform = await detectPlatform(client);
  if (platform.kind === 'windows') {
    const probe = wrapPowerShell('[Console]::Out.Write([Environment]::GetFolderPath("UserProfile"))');
    const raw = await execRawCommand(client, probe.wire, { timeoutMs: 15000, maxOutputBytes: 4096 });
    const parsed = parsePowerShellResult(raw.stdout, { nonce: probe.nonce, transportExitCode: raw.exitCode });
    const home = parsed.stdout.trim();
    if (parsed.exitCode !== 0 || !/^[A-Za-z]:[\\/]/.test(home)) {
      const detail = parsed.exitCode === 0 ? home || preview(raw.stderr) : `exit ${parsed.exitCode}`;
      throw new Error(`dsh-ssh: could not resolve the remote home directory on Windows${detail === '' ? '' : `: ${detail}`}`);
    }
    const normalized = normalizeWindowsPath(home);
    client.__dshSshHome = normalized;
    return normalized;
  }
  const result = await execCommand(client, 'printf %s "$HOME"', { timeoutMs: 15000, maxOutputBytes: 4096 });
  const home = result.stdout.trim();
  if (result.exitCode !== 0 || home === '' || !home.startsWith('/')) {
    throw new Error(`dsh-ssh: could not resolve the remote home directory${result.stderr.trim() === '' ? '' : `: ${result.stderr.trim()}`}`);
  }
  client.__dshSshHome = home;
  return home;
}

/**
 * Normalise a remote path, expanding `~` and resolving relative paths.
 *
 * A relative path is resolved against the profile's default remote directory; an
 * absolute one is returned unchanged. `~` is expanded only when a resolved home
 * is supplied — a caller that needs it must call {@link resolveHome} first,
 * because guessing (the old `/root` shortcut) is wrong for any non-root user.
 *
 * On a Windows remote the path is normalised to the Windows spelling
 * (`C:\…`), and the returned value is what callers display and what the shell
 * receives; SFTP functions convert it to `/C:/…` at their own boundary.
 *
 * @param {string} target - caller-supplied path.
 * @param {string} [defaultDir] - profile's default directory, used for relative paths.
 * @param {string} [home] - resolved remote home, for `~` expansion.
 * @param {{ kind: string } | string} [platform] - detected platform; inferred from `home` when omitted.
 * @returns {string} an absolute remote path.
 * @throws {Error} when the path is unusable or `~` cannot be expanded.
 */
export function resolveRemotePath(target, defaultDir, home, platform) {
  const kind = typeof platform === 'string' ? platform : (platform?.kind ?? (isWindowsPath(home) ? 'windows' : 'posix'));
  if (kind === 'windows') return resolveWindowsRemotePath(target, defaultDir, home);

  if (typeof target !== 'string' || target.trim() === '') throw new Error('dsh-ssh: a remote path is required');
  const raw = target.trim();
  if (raw.includes('\u0000') || /[\r\n]/.test(raw)) throw new Error('dsh-ssh: a remote path must not contain newlines or NUL');

  /** @param {string} value - a path that may start with `~`. */
  const expand = (value) => {
    if (value === '~') {
      if (typeof home !== 'string' || home === '') throw new Error('dsh-ssh: cannot expand "~" without a resolved home directory');
      return home;
    }
    if (value.startsWith('~/')) {
      if (typeof home !== 'string' || home === '') throw new Error('dsh-ssh: cannot expand "~/" without a resolved home directory');
      return `${home.replace(/\/+$/, '')}/${value.slice(2)}`;
    }
    return value;
  };

  const expanded = expand(raw);
  if (expanded.startsWith('/')) return expanded;
  const baseRaw = typeof defaultDir === 'string' && defaultDir.trim() !== '' ? defaultDir.trim() : '';
  // With no configured default directory, a relative path must still become
  // absolute: SFTP's and curl's notion of "current directory" is the server's
  // login home for one and a per-session default for the other, so leaving it
  // relative makes the destination depend on the transport. Falling back to the
  // resolved home keeps both transports on the same file.
  const base = baseRaw === '' ? (typeof home === 'string' && home !== '' ? home : '') : expand(baseRaw);
  if (base === '') throw new Error(`dsh-ssh: relative remote path ${JSON.stringify(raw)} needs a default remote directory or a resolved home directory`);
  const joined = `${base.replace(/\/+$/, '')}/${expanded}`;
  return joined;
}

/**
 * Upload one local file.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} localPath - absolute local path.
 * @param {string} remotePath - remote path.
 * @returns {Promise<number>} bytes transferred.
 */
export async function uploadFile(sftp, localPath, remotePath) {
  const stats = await fsp.stat(localPath);
  if (!stats.isFile()) throw new Error(`dsh-ssh: ${localPath} is not a regular file`);
  const remote = toSftpPath(remotePath);
  const parent = sftpParentOf(remote);
  if (parent !== '') await mkdirp(sftp, parent);
  await new Promise((resolve, reject) => {
    sftp.fastPut(localPath, remote, (error) => {
      if (error !== undefined && error !== null) reject(new Error(`dsh-ssh: cannot upload ${localPath} to ${remotePath}: ${describeSshError(error)}`));
      else resolve(undefined);
    });
  });
  return stats.size;
}

/** Suffix appended to the target path for each part of a chunked upload. */
const PART_SUFFIX = '.dsh-ssh-part-';

/**
 * `stat` that answers `null` for a missing path instead of throwing.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} target - the logical remote path.
 * @returns {Promise<any | null>} the attributes, or null when absent.
 */
async function statOrNull(sftp, target) {
  try {
    return await statRemote(sftp, target);
  } catch {
    return null;
  }
}

/**
 * The logical remote path of part `index` (0-based) of a chunked upload.
 *
 * @param {string} remotePath - the final target.
 * @param {number} index - 0-based part index.
 * @param {number} width - zero-pad width of the part number.
 * @returns {string} e.g. `/data/train.tar.dsh-ssh-part-0003`.
 */
function partPathOf(remotePath, index, width) {
  return `${remotePath}${PART_SUFFIX}${String(index + 1).padStart(width, '0')}`;
}

/**
 * The POSIX command that concatenates the parts into the final file.
 *
 * Parts are listed explicitly instead of with a glob: the target name is
 * user-supplied and may itself contain glob metacharacters.
 *
 * @param {string} remotePath - the final target.
 * @param {number} parts - part count.
 * @param {number} width - zero-pad width.
 * @returns {string} a shell command.
 */
function posixAssembleCommand(remotePath, parts, width) {
  const list = Array.from({ length: parts }, (_, index) => shellQuote(partPathOf(remotePath, index, width))).join(' ');
  return `cat -- ${list} > ${shellQuote(remotePath)}`;
}

/**
 * The POSIX command that removes the parts after a successful assembly.
 *
 * @param {string} remotePath - the final target.
 * @param {number} parts - part count.
 * @param {number} width - zero-pad width.
 * @returns {string} a shell command.
 */
function posixRemovePartsCommand(remotePath, parts, width) {
  const list = Array.from({ length: parts }, (_, index) => shellQuote(partPathOf(remotePath, index, width))).join(' ');
  return `rm -f -- ${list}`;
}

/**
 * The PowerShell script that concatenates the parts into the final file.
 *
 * The part names are generated from the literal base plus an index, so the script
 * stays short no matter how many parts there are — a Windows remote rejects a
 * command line over roughly 1900 characters.
 *
 * @param {string} remotePath - the Windows-spelled final target.
 * @param {number} parts - part count.
 * @param {number} width - zero-pad width.
 * @returns {string} a PowerShell script (execCommand wraps it).
 */
function windowsAssembleScript(remotePath, parts, width) {
  const base = psQuote(`${remotePath}${PART_SUFFIX}`);
  const target = psQuote(remotePath);
  return '$out=[System.IO.File]::Create(' + target + ');try{1..' + String(parts)
    + '|ForEach-Object{$p=' + base + '+$_.ToString().PadLeft(' + String(width) + ",'0');"
    + '$s=[System.IO.File]::OpenRead($p);try{$s.CopyTo($out)}finally{$s.Dispose()}}}finally{$out.Dispose()}';
}

/**
 * The PowerShell script that removes the parts after a successful assembly.
 *
 * @param {string} remotePath - the Windows-spelled final target.
 * @param {number} parts - part count.
 * @param {number} width - zero-pad width.
 * @returns {string} a PowerShell script (execCommand wraps it).
 */
function windowsRemovePartsScript(remotePath, parts, width) {
  const base = psQuote(`${remotePath}${PART_SUFFIX}`);
  return '1..' + String(parts) + '|ForEach-Object{Remove-Item -LiteralPath (' + base
    + '+$_.ToString().PadLeft(' + String(width) + ",'0')) -Force -ErrorAction SilentlyContinue}";
}

/**
 * Upload one local file in resumable parts and assemble it on the remote.
 *
 * ## Why parts
 *
 * A single SFTP stream is all-or-nothing: a 2.39 GB upload that dies at 83 % has
 * to start over, and the socket has to stay healthy for the whole transfer. Parts
 * make the operation resumable — a part already present with the expected size is
 * not re-sent — and bound each `fastPut` to one chunk.
 *
 * ## What is verified
 *
 * Every uploaded part is `stat`ed for its exact size, the assembled file is
 * checked against the local size, and only then are the parts deleted. On any
 * failure the parts stay on the remote, so re-running the same call resumes
 * instead of restarting.
 *
 * ## Cost
 *
 * Assembly needs the parts and the final file at the same time, so the remote
 * needs free space for both (about 2x the file size) until the parts are removed.
 *
 * @param {any} client - a ready `ssh2` client (used to run the assembly command).
 * @param {any} sftp - the SFTP session.
 * @param {string} localPath - absolute local file path.
 * @param {string} remotePath - logical remote target path.
 * @param {{ chunkSizeBytes: number, signal?: AbortSignal }} options - part size and cancellation.
 * @returns {Promise<{ bytes: number, parts: number, uploaded: number, reused: number, chunkSizeBytes: number, assembled: boolean }>} statistics.
 */
export async function uploadFileInParts(client, sftp, localPath, remotePath, options) {
  const stats = await fsp.stat(localPath);
  if (!stats.isFile()) throw new Error(`dsh-ssh: ${localPath} is not a regular file`);
  const total = stats.size;
  const chunkSizeBytes = Math.floor(Number(options?.chunkSizeBytes));
  if (!Number.isFinite(chunkSizeBytes) || chunkSizeBytes <= 0) {
    throw new Error(`dsh-ssh: invalid chunk size ${JSON.stringify(options?.chunkSizeBytes)}`);
  }
  const signal = options?.signal;
  const parts = Math.max(1, Math.ceil(total / chunkSizeBytes));
  const width = Math.max(4, String(parts).length);
  const expectedSize = (index) => (index < parts - 1 ? chunkSizeBytes : total - chunkSizeBytes * (parts - 1));
  const platform = await detectPlatform(client);

  const parent = sftpParentOf(toSftpPath(remotePath));
  if (parent !== '') await mkdirp(sftp, parent);

  // Already complete: this call is a retired retry, so do nothing.
  const existingTarget = await statOrNull(sftp, remotePath);
  if (existingTarget !== null && Number(existingTarget.size) === total) {
    return { bytes: total, parts, uploaded: 0, reused: parts, chunkSizeBytes, assembled: false };
  }

  let uploaded = 0;
  let reused = 0;
  const tempFile = path.join(os.tmpdir(), `dsh-ssh-part-${String(process.pid)}-${String(Date.now())}.tmp`);
  let handle;
  try {
    handle = await fsp.open(localPath, 'r');
    for (let index = 0; index < parts; index += 1) {
      if (signal?.aborted === true) throw new Error('dsh-ssh: 操作已取消（分片上传中止）');
      const expected = expectedSize(index);
      const partLogical = partPathOf(remotePath, index, width);
      const partRemote = toSftpPath(partLogical);
      const present = await statOrNull(sftp, partRemote);
      if (present !== null && Number(present.size) === expected) {
        reused += 1;
        continue;
      }
      const start = index * chunkSizeBytes;
      await pipeline(
        handle.createReadStream({ start, end: start + expected - 1, autoClose: false }),
        fs.createWriteStream(tempFile),
      );
      await uploadFile(sftp, tempFile, partLogical);
      const after = await statOrNull(sftp, partRemote);
      if (after === null || Number(after.size) !== expected) {
        throw new Error(
          `dsh-ssh: 分片 ${index + 1}/${parts} 上传后大小不符（期望 ${expected}，实际 ${after === null ? '缺失' : String(after.size)}）；`
          + '分片保留在远端，重跑同一调用会从断点续传',
        );
      }
      uploaded += 1;
    }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await fsp.rm(tempFile, { force: true }).catch(() => undefined);
  }

  const assemble = platform.kind === 'windows'
    ? windowsAssembleScript(remotePath, parts, width)
    : posixAssembleCommand(remotePath, parts, width);
  const assembled = await execCommand(client, assemble, { timeoutMs: 30 * 60 * 1000, maxOutputBytes: 8192 });
  if (assembled.timedOut || assembled.exitCode !== 0) {
    const detail = (assembled.stderr.trim() === '' ? assembled.stdout : assembled.stderr).trim().slice(-500);
    throw new Error(
      `dsh-ssh: 远端拼接分片失败（exit ${assembled.exitCode === null ? '未知' : String(assembled.exitCode)}）${detail === '' ? '' : `：${detail}`}；`
      + `分片保留在远端（${parts} 片），重跑同一调用会从断点续传`,
    );
  }

  const finalStats = await statOrNull(sftp, remotePath);
  if (finalStats === null || Number(finalStats.size) !== total) {
    throw new Error(
      `dsh-ssh: 远端拼接后大小不符（期望 ${total}，实际 ${finalStats === null ? '缺失' : String(finalStats.size)}）；`
      + '分片保留在远端，重跑同一调用会从断点续传',
    );
  }

  const remove = platform.kind === 'windows'
    ? windowsRemovePartsScript(remotePath, parts, width)
    : posixRemovePartsCommand(remotePath, parts, width);
  await execCommand(client, remove, { timeoutMs: 2 * 60 * 1000, maxOutputBytes: 4096 }).catch(() => undefined);

  return { bytes: total, parts, uploaded, reused, chunkSizeBytes, assembled: true };
}

/**
 * Upload a directory tree.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} localDir - absolute local directory.
 * @param {string} remoteDir - remote directory.
 * @returns {Promise<{ files: number, bytes: number }>} transfer statistics.
 */
export async function uploadDirectory(sftp, localDir, remoteDir) {
  const root = toSftpPath(remoteDir);
  await mkdirp(sftp, root);
  /** @type {{ files: number, bytes: number }} */
  const totals = { files: 0, bytes: 0 };
  const walk = async (from, to) => {
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      const localChild = path.join(from, entry.name);
      const remoteChild = `${String(to).replace(/\/+$/, '')}/${entry.name}`;
      if (entry.isDirectory()) {
        await mkdirp(sftp, remoteChild);
        await walk(localChild, remoteChild);
      } else if (entry.isFile()) {
        totals.bytes += await uploadFile(sftp, localChild, remoteChild);
        totals.files += 1;
      }
      // Symlinks are skipped on purpose: following one can leave the tree the
      // caller asked for and, on a Windows source, can point at a junction cycle.
    }
  };
  await walk(localDir, root);
  return totals;
}

/**
 * Download one remote file.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} remotePath - remote path.
 * @param {string} localPath - absolute local path.
 * @returns {Promise<number>} bytes transferred.
 */
export async function downloadFile(sftp, remotePath, localPath) {
  await fsp.mkdir(path.dirname(localPath), { recursive: true });
  const remote = toSftpPath(remotePath);
  await new Promise((resolve, reject) => {
    sftp.fastGet(remote, localPath, (error) => {
      if (error !== undefined && error !== null) reject(new Error(`dsh-ssh: cannot download ${remotePath}: ${describeSshError(error)}`));
      else resolve(undefined);
    });
  });
  const stats = await fsp.stat(localPath);
  return stats.size;
}

/**
 * Download a remote directory tree.
 *
 * @param {any} sftp - the SFTP session.
 * @param {string} remoteDir - remote directory.
 * @param {string} localDir - absolute local directory.
 * @returns {Promise<{ files: number, bytes: number }>} transfer statistics.
 */
export async function downloadDirectory(sftp, remoteDir, localDir) {
  await fsp.mkdir(localDir, { recursive: true });
  const root = toSftpPath(remoteDir);
  /** @type {{ files: number, bytes: number }} */
  const totals = { files: 0, bytes: 0 };
  const walk = async (from, to) => {
    const entries = await readdir(sftp, from);
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..') continue;
      const remoteChild = `${String(from).replace(/\/+$/, '')}/${entry.name}`;
      const localChild = path.join(to, entry.name);
      if (entry.isDirectory) {
        await fsp.mkdir(localChild, { recursive: true });
        await walk(remoteChild, localChild);
      } else {
        totals.bytes += await downloadFile(sftp, remoteChild, localChild);
        totals.files += 1;
      }
    }
  };
  await walk(root, localDir);
  return totals;
}

/**
 * Parse one small remote file that should contain a number (`job.pid`,
 * `job.exit`). Returns `undefined` for anything unparsable so callers can decide
 * whether that means "not written yet" or "unexpected content".
 *
 * @param {unknown} text - file content.
 * @param {number} minimum - smallest accepted value.
 * @returns {number | undefined} the number.
 */
function parseRemoteNumber(text, minimum) {
  const value = Number.parseInt(String(text ?? '').trim(), 10);
  return Number.isInteger(value) && value >= minimum ? value : undefined;
}

/**
 * The job manager: scripts, status, logs and termination for long-running remote
 * commands.
 *
 * Two implementations share one caller-facing contract. POSIX uses an uploaded
 * `run.sh` started with `setsid nohup` and answers status from `kill -0`. Windows
 * uploads a `job.ps1`, starts it through a scheduled task (the only detach
 * mechanism that survives the SSH session — see the `windows` module note) and
 * answers status from the job files over SFTP plus one `Get-Process` check.
 */
export class JobManager {
  /**
   * @param {{ exec: typeof execCommand, sftp: typeof withSftp }} [deps] - injectable for tests.
   */
  constructor(deps = {}) {
    this.exec = deps.exec ?? execCommand;
    this.sftp = deps.sftp ?? withSftp;
  }

  /**
   * The absolute remote directory of one job.
   *
   * Absolute on purpose: every remote command here quotes paths with
   * {@link shellQuote}, and single quotes stop `~` from expanding. The home
   * directory is resolved once per connection instead.
   *
   * @param {string} home - the resolved remote home.
   * @param {string} jobId - validated job id.
   * @returns {string} e.g. `/root/.dsh-ssh/jobs/train-20261021…` or `C:\Users\me\.dsh-ssh\jobs\…`.
   */
  jobDir(home, jobId) {
    const base = String(home).replace(/[\\/]+$/, '');
    const id = assertJobId(jobId);
    return isWindowsPath(home) ? `${base}\\${WINDOWS_JOBS_ROOT}\\${id}` : `${base}/${JOBS_ROOT}/${id}`;
  }

  /**
   * Start one job on a Windows remote through a scheduled task.
   *
   * The script is uploaded with a UTF-8 BOM (PowerShell 5.1 would otherwise read
   * non-ASCII paths in it as ANSI), registered as a task that runs a `.ps1`
   * directly, and started. The task itself is removed when the job is seen
   * finished or stopped.
   *
   * @param {any} client - a ready client.
   * @param {{ command: string, label?: string, cwd?: string, jobId?: string }} request - what to run.
   * @returns {Promise<{ jobId: string, dir: string, pid: number | null, logFile: string, startedAt: string }>} the job handle.
   */
  async startWindows(client, request) {
    const jobId = request.jobId === undefined ? makeJobId(request.label) : assertJobId(request.jobId);
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const pidFile = `${dir}\\job.pid`;
    const exitFile = `${dir}\\job.exit`;
    const logFile = `${dir}\\job.log`;
    const cwd = typeof request.cwd === 'string' ? request.cwd.trim() : '';
    const resolvedCwd = cwd === '' ? '' : resolveRemotePath(cwd, home, home, 'windows');
    const taskName = windowsTaskName(jobId);
    const script = buildWindowsJobScript({ command: request.command, cwd: resolvedCwd, logFile, pidFile, exitFile, taskName });
    const scriptPath = `${dir}\\job.ps1`;

    await this.sftp(client, async (sftp) => {
      await mkdirp(sftp, dir);
      await writeRemoteFile(sftp, scriptPath, windowsScriptBytes(script));
    });

    const registered = await this.exec(client, windowsTaskRegisterScript({ taskName, scriptPath, pidFile }), { timeoutMs: 120000 });
    if (registered.exitCode !== 0) {
      throw new Error(
        `dsh-ssh: could not start job ${jobId} on the Windows remote: ${registered.stderr.trim() || `exit ${String(registered.exitCode)}`}. ` +
          `The job directory ${dir} is kept for inspection; remove it with ssh_exec if it is not needed.`,
      );
    }
    const pidMatch = /dsh-pid=(\d+)/.exec(registered.stdout);
    let pid = pidMatch === null ? null : Number.parseInt(pidMatch[1], 10);

    if (pid === null) {
      // The registration script waits for job.ps1's PID before returning. An empty
      // answer means the task never got far enough to write it. A task that is
      // merely slow (state=Running) gets one short grace read on the SFTP path
      // before the failure is reported.
      const diagnostic = await this.exec(client, windowsTaskStateScript(taskName), { timeoutMs: 30000 }).catch(() => undefined);
      const detail =
        diagnostic === undefined || diagnostic.stdout.trim() === ''
          ? 'no task state available'
          : diagnostic.stdout.trim().split(/\r?\n/).join(', ');
      if (/task-state=Running/i.test(detail)) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        try {
          const text = await this.sftp(client, async (sftp) => await readRemoteText(sftp, pidFile, { maxBytes: 64 }));
          const parsed = Number.parseInt(text.trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
        } catch {
          // Still nothing; fall through to the error.
        }
      }
      if (pid === null) {
        await this.removeWindowsTask(client, jobId);
        throw new Error(
          `dsh-ssh: the Windows scheduled task for job ${jobId} was registered but never reported a PID (${detail}). ` +
            'This usually means Task Scheduler could not start the task — the login user may lack permission to register/run tasks, ' +
            `or PowerShell could not start. The job directory ${dir} is kept for inspection (job.log/job.exit); check the Task Scheduler history too.`,
        );
      }
    }
    return { jobId, dir, pid, logFile, startedAt: new Date().toISOString() };
  }

  /**
   * Read one Windows job's files in one SFTP session.
   *
   * @param {any} client - a ready client.
   * @param {string} dir - the job directory (Windows spelling).
   * @returns {Promise<{ missing: boolean, logBytes: number, exitCode?: number, pid?: number, pidText?: string }>} the snapshot.
   */
  async readWindowsJobState(client, dir) {
    return await this.sftp(client, async (sftp) => {
      const exists = await statRemote(sftp, dir).then(() => true).catch(() => false);
      if (!exists) return { missing: true, logBytes: 0 };
      const logBytes = await statRemote(sftp, `${dir}\\job.log`)
        .then((attrs) => (typeof attrs.size === 'number' ? attrs.size : 0))
        .catch(() => 0);
      const exitText = await readRemoteText(sftp, `${dir}\\job.exit`, { maxBytes: 64 }).catch(() => undefined);
      if (exitText !== undefined) return { missing: false, logBytes, exitCode: parseRemoteNumber(exitText, 0) ?? -1 };
      const pidText = await readRemoteText(sftp, `${dir}\\job.pid`, { maxBytes: 64 }).catch(() => '');
      return { missing: false, logBytes, pid: parseRemoteNumber(pidText, 1), pidText: pidText.trim() };
    });
  }

  /**
   * Read one Windows job's state.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @returns {Promise<{ jobId: string, state: 'running' | 'exited' | 'unknown', exitCode: number, pid: number, logBytes: number }>} the state.
   */
  async statusWindows(client, jobId) {
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const snapshot = await this.readWindowsJobState(client, dir);
    if (snapshot.missing) return { jobId, state: 'unknown', exitCode: -1, pid: -1, logBytes: 0 };
    if (snapshot.exitCode !== undefined) {
      // The task has done its work and stays registered until someone removes
      // it; polling status is that someone.
      await this.removeWindowsTask(client, jobId);
      return { jobId, state: 'exited', exitCode: snapshot.exitCode, pid: -1, logBytes: snapshot.logBytes };
    }
    if (snapshot.pid !== undefined && (await this.alivePids(client, [snapshot.pid])).has(snapshot.pid)) {
      return { jobId, state: 'running', exitCode: -1, pid: snapshot.pid, logBytes: snapshot.logBytes };
    }
    return { jobId, state: 'unknown', exitCode: -1, pid: snapshot.pid ?? -1, logBytes: snapshot.logBytes };
  }

  /**
   * Read a slice of one Windows job's log over SFTP.
   *
   * Byte ranges over SFTP are exact and need no shell (`tail`/`wc` do not exist
   * on Windows), which is why this branch does not use {@link execCommand}.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @param {{ offset?: number, maxBytes?: number }} [options] - byte offset and cap.
   * @returns {Promise<{ jobId: string, chunk: string, offset: number, totalBytes: number, nextOffset: number, truncated: boolean }>} the slice.
   */
  async logWindows(client, jobId, options = {}) {
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const offset = Number.isFinite(options.offset) && Number(options.offset) > 0 ? Math.floor(Number(options.offset)) : 0;
    const maxBytes = Number.isFinite(options.maxBytes) && Number(options.maxBytes) > 0 ? Math.floor(Number(options.maxBytes)) : 65536;
    const slice = await this.sftp(client, async (sftp) => {
      try {
        return await readRemoteRange(sftp, `${dir}\\job.log`, { offset, maxBytes });
      } catch {
        return { chunk: '', offset, totalBytes: 0, bytes: 0 };
      }
    });
    // A window smaller than one encoded character (maxBytes 1–3) trims to zero
    // bytes, so a caller that loops on `truncated` would spin forever. Re-read
    // with a window large enough for any UTF-8 character.
    let effective = slice;
    if (slice.chunk === '' && slice.bytes === 0 && offset < slice.totalBytes) {
      effective = await this.sftp(client, async (sftp) => {
        try {
          return await readRemoteRange(sftp, `${dir}\\job.log`, { offset, maxBytes: Math.max(16, maxBytes * 4) });
        } catch {
          return { chunk: '', offset, totalBytes: slice.totalBytes, bytes: 0 };
        }
      });
    }
    const chunk = effective.chunk;
    // Advance by the bytes actually consumed (a UTF-8 character boundary), not by
    // the decoded string's byte length: those differ when a multi-byte character
    // is split, and the difference would make every subsequent read lose bytes.
    const nextOffset = offset + effective.bytes;
    return { jobId, chunk, offset, totalBytes: effective.totalBytes, nextOffset, truncated: nextOffset < effective.totalBytes };
  }

  /**
   * Stop one Windows job: kill the process tree, record the stop, remove the task.
   *
   * The killed process cannot write its own exit-code file (the write happens
   * after the command returns), so a successful stop records `143` — the
   * conventional "terminated by SIGTERM" code — and `status` can then answer
   * `exited` instead of `unknown`.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @returns {Promise<{ jobId: string, stopped: boolean, pid: number }>} the outcome.
   */
  async stopWindows(client, jobId) {
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const snapshot = await this.readWindowsJobState(client, dir);
    if (snapshot.missing || snapshot.exitCode !== undefined || snapshot.pid === undefined) {
      await this.removeWindowsTask(client, jobId);
      return { jobId, stopped: false, pid: -1 };
    }
    const kill = await this.exec(client, windowsStopProcessScript(snapshot.pid), { timeoutMs: 30000 });
    const stopped = /\bKILLED\b/.test(kill.stdout);
    if (stopped) {
      // Only record 143 when the process was actually killed; a job whose process
      // had already vanished is not a successful stop, and claiming otherwise
      // would tell the user it was terminated when it simply ended.
      try {
        await this.sftp(client, async (sftp) => {
          await writeRemoteFile(sftp, `${dir}\\job.exit`, '143');
        });
      } catch {
        // The record is a convenience; the process is already gone.
      }
    }
    await this.removeWindowsTask(client, jobId);
    return { jobId, stopped, pid: snapshot.pid };
  }

  /**
   * List this Windows remote's jobs, newest first.
   *
   * @param {any} client - a ready client.
   * @returns {Promise<Array<{ jobId: string, state: string, exitCode: number, pid: number, logBytes: number }>>} jobs.
   */
  async listWindows(client) {
    const home = await resolveHome(client);
    const root = `${home.replace(/[\\/]+$/, '')}\\${WINDOWS_JOBS_ROOT}`;
    const entries = await this.sftp(client, async (sftp) => {
      /** @type {any[]} */
      const remoteEntries = await new Promise((resolve) => {
        sftp.readdir(toSftpPath(root), (error, list) => resolve(error === undefined || error === null ? list : []));
      });
      /** @type {Array<{ jobId: string, logBytes: number, exitCode?: number, pid?: number }>} */
      const found = [];
      for (const entry of remoteEntries) {
        const jobId = String(entry.filename);
        if (!JOB_ID.test(jobId)) continue;
        // Jobs are directories. Without this, a stray file whose name happens to
        // match the id pattern (`notes.txt`) would be listed as an unknown job.
        const isDirectory = entry.attrs !== undefined && typeof entry.attrs.isDirectory === 'function' && entry.attrs.isDirectory();
        if (!isDirectory) continue;
        const dir = `${root}\\${jobId}`;
        const logBytes = await statRemote(sftp, `${dir}\\job.log`)
          .then((attrs) => (typeof attrs.size === 'number' ? attrs.size : 0))
          .catch(() => 0);
        const exitText = await readRemoteText(sftp, `${dir}\\job.exit`, { maxBytes: 64 }).catch(() => undefined);
        const pidText = exitText === undefined ? await readRemoteText(sftp, `${dir}\\job.pid`, { maxBytes: 64 }).catch(() => '') : '';
        found.push({
          jobId,
          logBytes,
          exitCode: exitText === undefined ? undefined : (parseRemoteNumber(exitText, 0) ?? -1),
          pid: parseRemoteNumber(pidText, 1),
        });
      }
      return found;
    });
    const alive = await this.alivePids(client, entries.filter((entry) => entry.exitCode === undefined && entry.pid !== undefined).map((entry) => entry.pid));
    const jobs = entries.map((entry) => {
      if (entry.exitCode !== undefined) return { jobId: entry.jobId, state: 'exited', exitCode: entry.exitCode, pid: -1, logBytes: entry.logBytes };
      if (entry.pid !== undefined && alive.has(entry.pid)) return { jobId: entry.jobId, state: 'running', exitCode: -1, pid: entry.pid, logBytes: entry.logBytes };
      return { jobId: entry.jobId, state: 'unknown', exitCode: -1, pid: entry.pid ?? -1, logBytes: entry.logBytes };
    });
    jobs.sort((a, b) => b.jobId.localeCompare(a.jobId));
    return jobs;
  }

  /**
   * Which of the given PIDs are alive right now.
   *
   * @param {any} client - a ready client.
   * @param {number[]} pids - candidate process ids.
   * @returns {Promise<Set<number>>} the live ids.
   */
  async alivePids(client, pids) {
    const wanted = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
    if (wanted.length === 0) return new Set();
    const result = await this.exec(client, windowsAlivePidsScript(wanted), { timeoutMs: 30000 });
    /** @type {Set<number>} */
    const alive = new Set();
    if (result.exitCode !== 0) return alive;
    for (const line of result.stdout.split(/\r?\n/)) {
      const parsed = Number.parseInt(line.trim(), 10);
      if (Number.isInteger(parsed)) alive.add(parsed);
    }
    return alive;
  }

  /**
   * Remove one job's scheduled task, tolerating its absence.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @returns {Promise<void>} resolves when the attempt finished.
   */
  async removeWindowsTask(client, jobId) {
    try {
      await this.exec(client, windowsTaskRemoveScript(windowsTaskName(jobId)), { timeoutMs: 20000 });
    } catch {
      // Best effort: a leftover task is inert, and failing a status read over it
      // would be worse than leaving it.
    }
  }

  /**
   * Start one job.
   *
   * @param {any} client - a ready client.
   * @param {{ command: string, label?: string, cwd?: string, jobId?: string }} request - what to run.
   * @returns {Promise<{ jobId: string, dir: string, pid: number | null, logFile: string, startedAt: string }>} the job handle.
   */
  async start(client, request) {
    const platform = await detectPlatform(client);
    if (platform.kind === 'windows') return await this.startWindows(client, request);
    const jobId = request.jobId === undefined ? makeJobId(request.label) : assertJobId(request.jobId);
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const pidFile = `${dir}/job.pid`;
    const exitFile = `${dir}/job.exit`;
    const logFile = `${dir}/job.log`;
    const cwd = typeof request.cwd === 'string' ? request.cwd.trim() : '';

    const ready = await this.exec(client, `mkdir -p ${shellQuote(dir)}`, { timeoutMs: 30000 });
    if (ready.exitCode !== 0) {
      throw new Error(`dsh-ssh: could not create the job directory ${dir}: ${ready.stderr.trim() || `exit ${String(ready.exitCode)}`}`);
    }

    const script = jobScript({ command: request.command, cwd: cwd === '' ? '' : resolveRemotePath(cwd, home, home), logFile, pidFile, exitFile });
    const localTemp = path.join(await fsp.mkdtemp(path.join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'dsh-ssh-job-')), 'run.sh');
    await fsp.writeFile(localTemp, script, 'utf8');
    try {
      await this.sftp(client, async (sftp) => {
        await uploadFile(sftp, localTemp, `${dir}/run.sh`);
      });
    } finally {
      await fsp.rm(localTemp, { force: true }).catch(() => {});
    }

    const launch =
      `cd ${shellQuote(dir)} && chmod +x run.sh && ` +
      `if command -v setsid >/dev/null 2>&1; then setsid nohup bash run.sh >/dev/null 2>&1 < /dev/null & else nohup bash run.sh >/dev/null 2>&1 < /dev/null & fi; ` +
      `sleep 0.3; cat job.pid 2>/dev/null || echo ''`;
    const launched = await this.exec(client, launch, { timeoutMs: 30000 });
    if (launched.exitCode !== 0) {
      throw new Error(`dsh-ssh: could not start job ${jobId}: ${launched.stderr.trim() || `exit ${String(launched.exitCode)}`}`);
    }
    const pidText = launched.stdout.trim();
    const pid = /^\d+$/.test(pidText) ? Number.parseInt(pidText, 10) : null;

    return { jobId, dir, pid, logFile: `${dir}/job.log`, startedAt: new Date().toISOString() };
  }

  /**
   * Read one job's state from the remote filesystem.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @returns {Promise<{ jobId: string, state: 'running' | 'exited' | 'unknown', exitCode: number | null, pid: number | null, logBytes: number }>} the state.
   */
  async status(client, jobId) {
    assertJobId(jobId);
    const platform = await detectPlatform(client);
    if (platform.kind === 'windows') return await this.statusWindows(client, jobId);
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const probe =
      `cd ${shellQuote(dir)} 2>/dev/null || { echo 'MISSING:'; exit 0; }; ` +
      `size=$(wc -c < job.log 2>/dev/null || echo 0); ` +
      `if [ -f job.exit ]; then echo "EXITED:$(cat job.exit):$size"; ` +
      `else pid=$(cat job.pid 2>/dev/null); ` +
      `if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "RUNNING:$pid:$size"; else echo "UNKNOWN:$pid:$size"; fi; fi`;
    const result = await this.exec(client, probe, { timeoutMs: 30000 });
    if (result.exitCode !== 0) {
      throw new Error(`dsh-ssh: could not read the state of job ${jobId}: ${result.stderr.trim() || `exit ${String(result.exitCode)}`}`);
    }
    const line = result.stdout.trim().split(/\r?\n/).pop() ?? '';
    // `-1` rather than `null`: the tool output schema declares numbers, and the
    // registry rejects a `null` at runtime *after* the work succeeded. `-1` means
    // "not applicable / unknown" and is documented as such in the tool schema.
    if (line.startsWith('MISSING')) return { jobId, state: 'unknown', exitCode: -1, pid: -1, logBytes: 0 };
    const match = /^(RUNNING|EXITED|UNKNOWN):([^:]*):(\d+)$/.exec(line);
    if (match === null) return { jobId, state: 'unknown', exitCode: -1, pid: -1, logBytes: 0 };
    const state = match[1] === 'EXITED' ? 'exited' : match[1] === 'RUNNING' ? 'running' : 'unknown';
    const parsed = match[2] === '' ? -1 : Number.parseInt(match[2], 10);
    const number = Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
    return {
      jobId,
      state,
      exitCode: state === 'exited' ? number : -1,
      pid: state === 'running' ? number : -1,
      logBytes: Number.parseInt(match[3], 10),
    };
  }

  /**
   * Read a slice of one job's log.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @param {{ offset?: number, maxBytes?: number }} [options] - byte offset and cap.
   * @returns {Promise<{ jobId: string, chunk: string, offset: number, totalBytes: number, nextOffset: number, truncated: boolean }>} the slice.
   */
  async log(client, jobId, options = {}) {
    assertJobId(jobId);
    const platform = await detectPlatform(client);
    if (platform.kind === 'windows') return await this.logWindows(client, jobId, options);
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const offset = Number.isFinite(options.offset) && Number(options.offset) > 0 ? Math.floor(Number(options.offset)) : 0;
    const maxBytes = Number.isFinite(options.maxBytes) && Number(options.maxBytes) > 0 ? Math.floor(Number(options.maxBytes)) : 65536;
    const probe =
      `cd ${shellQuote(dir)} 2>/dev/null || { echo '@@MISSING'; exit 0; }; ` +
      `size=$(wc -c < job.log 2>/dev/null || echo 0); ` +
      `echo "@@SIZE:$size"; ` +
      `tail -c +${offset + 1} job.log 2>/dev/null | head -c ${maxBytes}`;
    const result = await this.exec(client, probe, { timeoutMs: 60000, maxOutputBytes: maxBytes + 128 });
    if (result.exitCode !== 0) {
      throw new Error(`dsh-ssh: could not read the log of job ${jobId}: ${result.stderr.trim() || `exit ${String(result.exitCode)}`}`);
    }
    const text = result.stdout;
    const headerMatch = /@@(?:SIZE:(\d+)|MISSING)/.exec(text);
    if (headerMatch === null) return { jobId, chunk: text, offset, totalBytes: 0, nextOffset: offset, truncated: false };
    if (headerMatch[0] === '@@MISSING') return { jobId, chunk: '', offset, totalBytes: 0, nextOffset: offset, truncated: false };
    const totalBytes = Number.parseInt(headerMatch[1], 10);
    const body = text.slice(headerMatch.index + headerMatch[0].length);
    const chunk = body.replace(/^\r?\n/, '');
    return {
      jobId,
      chunk,
      offset,
      totalBytes,
      nextOffset: offset + Buffer.byteLength(chunk, 'utf8'),
      truncated: totalBytes - offset > Buffer.byteLength(chunk, 'utf8'),
    };
  }

  /**
   * Terminate one job's process group.
   *
   * A job started through `setsid` leads its own process group, so killing the
   * group takes the whole pipeline down instead of just the wrapper.
   *
   * @param {any} client - a ready client.
   * @param {string} jobId - validated id.
   * @returns {Promise<{ jobId: string, stopped: boolean, pid: number | null }>} the outcome.
   */
  async stop(client, jobId) {
    assertJobId(jobId);
    const platform = await detectPlatform(client);
    if (platform.kind === 'windows') return await this.stopWindows(client, jobId);
    const home = await resolveHome(client);
    const dir = this.jobDir(home, jobId);
    const probe =
      `cd ${shellQuote(dir)} 2>/dev/null || { echo 'MISSING:'; exit 0; }; ` +
      `pid=$(cat job.pid 2>/dev/null); ` +
      `if [ -z "$pid" ]; then echo 'NOPID:'; exit 0; fi; ` +
      `if kill -TERM -- -"$pid" 2>/dev/null; then echo "SIGNALED:$pid"; ` +
      `elif kill -TERM "$pid" 2>/dev/null; then echo "SIGNALED:$pid"; else echo "DEAD:$pid"; fi`;
    const result = await this.exec(client, probe, { timeoutMs: 30000 });
    if (result.exitCode !== 0) {
      throw new Error(`dsh-ssh: could not stop job ${jobId}: ${result.stderr.trim() || `exit ${String(result.exitCode)}`}`);
    }
    const line = result.stdout.trim().split(/\r?\n/).pop() ?? '';
    if (line.startsWith('MISSING')) return { jobId, stopped: false, pid: -1 };
    const match = /^(SIGNALED|DEAD|NOPID):(.*)$/.exec(line);
    if (match === null) return { jobId, stopped: false, pid: -1 };
    const pid = /^\d+$/.test(match[2]) ? Number.parseInt(match[2], 10) : -1;
    return { jobId, stopped: match[1] === 'SIGNALED', pid };
  }

  /**
   * List this server's jobs, newest first.
   *
   * @param {any} client - a ready client.
   * @returns {Promise<Array<{ jobId: string, state: string, exitCode: number | null, pid: number | null, logBytes: number }>>} jobs.
   */
  async list(client) {
    const platform = await detectPlatform(client);
    if (platform.kind === 'windows') return await this.listWindows(client);
    const home = await resolveHome(client);
    const dir = `${home.replace(/\/+$/, '')}/${JOBS_ROOT}`;
    const listing = await this.exec(
      client,
      `ls -1 ${shellQuote(dir)} 2>/dev/null || true; echo '---'; ` +
        `for d in ${shellQuote(dir)}/*/; do [ -d "$d" ] || continue; id=$(basename "$d"); ` +
        `size=$(wc -c < "$d/job.log" 2>/dev/null || echo 0); ` +
        `if [ -f "$d/job.exit" ]; then echo "EXITED:$id:$(cat "$d/job.exit"):$size"; ` +
        `else pid=$(cat "$d/job.pid" 2>/dev/null); ` +
        `if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "RUNNING:$id:$pid:$size"; else echo "UNKNOWN:$id:$pid:$size"; fi; fi; done`,
      { timeoutMs: 60000 },
    );
    if (listing.exitCode !== 0) return [];
    /** @type {Array<{ jobId: string, state: string, exitCode: number | null, pid: number | null, logBytes: number }>} */
    const jobs = [];
    for (const line of listing.stdout.split(/\r?\n/)) {
      const match = /^(RUNNING|EXITED|UNKNOWN):([^:]+):([^:]*):(\d+)$/.exec(line.trim());
      if (match === null) continue;
      const state = match[1] === 'EXITED' ? 'exited' : match[1] === 'RUNNING' ? 'running' : 'unknown';
      const parsed = match[3] === '' ? -1 : Number.parseInt(match[3], 10);
      const number = Number.isInteger(parsed) && parsed >= 0 ? parsed : -1;
      jobs.push({
        jobId: match[2],
        state,
        exitCode: state === 'exited' ? number : -1,
        pid: state === 'running' ? number : -1,
        logBytes: Number.parseInt(match[4], 10),
      });
    }
    // job ids embed a sortable timestamp; newest first is what a caller wants.
    jobs.sort((a, b) => b.jobId.localeCompare(a.jobId));
    return jobs;
  }
}
