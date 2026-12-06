/**
 * 为「外部工具」准备一台 SSH 服务器：本地密钥、远端授权、known_hosts、`~/.ssh/config`。
 *
 * ## 为什么需要这一层
 *
 * `dsh-ssh` 自己的连接用 ssh2 库 + 凭据库里的密码，所以插件内的 `ssh_*` 工具**不需要**
 * 本机 OpenSSH 或密钥。但一旦要让**别的程序**（`git`、`rsync`、`git-annex`、`scp`、
 * `sshfs`）通过 SSH 访问同一台机器，就完全是另一套前提：
 *
 * ```text
 * git push ssh://host/repo.git
 * git annex copy --to nas        # type=rsync remote
 * rsync -e ssh ...
 * ```
 *
 * 这些程序**只认本机 OpenSSH 的配置**，它们不知道插件凭据库里存了什么。于是每次都要
 * 手工做四步：生成密钥 → 追加到远端 `authorized_keys` → 把主机键写进 `known_hosts`
 * （否则 `Host key verification failed`）→ 写 `~/.ssh/config` 别名。手工做还容易踩坑：
 * PowerShell `Set-Content -Encoding utf8` 会写 BOM，而 **ssh 不认带 BOM 的 config**
 * （`Bad configuration option: \357\273\277host`，2026-12-06 实测踩到）。
 *
 * 本模块把这些步骤做成**纯函数 + 一次钥匙生成**：不联网络、不读凭据，便于离线单测；
 * 真正的远端读写与连接在 `tools-setup.mjs` 里完成。
 *
 * @module dsh-ssh/lib/setup
 */

import { createHash } from 'node:crypto';

import { loadSsh2 } from './ssh.mjs';

/** `known_hosts` 里 22 端口用 `host`，非 22 端口用 `[host]:port`。 */
export const DEFAULT_SSH_PORT = 22;

/**
 * 从 OpenSSH 的 `<type> <base64> [comment]` 行里取出各段。
 *
 * @param {string} line - authorized_keys / known_hosts 的一行。
 * @returns {{ type: string, base64: string, comment: string } | undefined} 三段；不是合法行时 undefined。
 */
export function splitSshKeyLine(line) {
  const text = String(line ?? '').trim();
  if (text.length === 0 || text.startsWith('#')) return undefined;
  const match = /^(\S+)\s+(\S+)(?:\s+(.*))?$/u.exec(text);
  if (match === null) return undefined;
  return { type: match[1], base64: match[2], comment: (match[3] ?? '').trim() };
}

/**
 * 算 OpenSSH 风格的密钥指纹：`SHA256:<base64 无填充>`。
 *
 * 与 `ssh-keygen -lf` 的输出一致，便于用户拿它和 `ssh-keygen` 的结果对照。
 *
 * @param {string} keyLine - `<type> <base64> [comment]`。
 * @returns {string} 指纹；不是合法行时为空串。
 */
export function keyFingerprint(keyLine) {
  const parts = splitSshKeyLine(keyLine);
  if (parts === undefined) return '';
  let blob;
  try {
    blob = Buffer.from(parts.base64, 'base64');
  } catch {
    return '';
  }
  if (blob.length === 0) return '';
  const digest = createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '');
  return `SHA256:${digest}`;
}

/**
 * 从 SSH 线格式的公钥 blob 里读出算法名。
 *
 * 线格式 = `uint32 长度 + 算法名字节 + 密钥数据`。ssh2 的 `hostVerifier` 只给原始 blob，
 * 不给算法名，而 `known_hosts` 行需要它，所以这里自己解析。
 *
 * @param {Buffer} blob - 原始公钥 blob。
 * @returns {string} 算法名（如 `ssh-ed25519`）；解析失败时为空串。
 */
export function algorithmOfKeyBlob(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < 4) return '';
  const length = blob.readUInt32BE(0);
  if (length === 0 || length > 64 || 4 + length > blob.length) return '';
  return blob.subarray(4, 4 + length).toString('utf8');
}

/**
 * 生成一条 `known_hosts` 记录。
 *
 * @param {string} host - 主机名或 IP。
 * @param {number} port - 端口。
 * @param {string} algorithm - 算法名（`ssh-ed25519` 等）。
 * @param {string} base64 - 主机键的 base64。
 * @returns {string} 一行 `known_hosts`（不含换行）。
 */
export function formatKnownHostsLine(host, port, algorithm, base64) {
  const destination = Number(port) === DEFAULT_SSH_PORT ? String(host) : `[${host}]:${Number(port)}`;
  return `${destination} ${algorithm} ${base64}`;
}

/**
 * 把一条主机键追加进 `known_hosts` 文本（同一把键不重复写）。
 *
 * 只按「主机 + 算法 + base64」比对：同一台机器换过主机键（重装系统）时，旧行保留、
 * 新行追加 —— 这与 OpenSSH 的「冲突就警告」行为一致，**不**替用户删旧行。
 *
 * @param {string} text - 现有 `known_hosts` 内容（可为空串）。
 * @param {{ host: string, port: number, algorithm: string, base64: string }} entry - 要写入的主机键。
 * @returns {{ text: string, changed: boolean }} 新文本与是否变化。
 */
export function addKnownHostsEntry(text, entry) {
  const existing = String(text ?? '');
  const line = formatKnownHostsLine(entry.host, entry.port, entry.algorithm, entry.base64);
  const destination = Number(entry.port) === DEFAULT_SSH_PORT ? String(entry.host) : `[${entry.host}]:${Number(entry.port)}`;
  // known_hosts 的行是 `<destination> <algorithm> <base64>`，与 authorized_keys 的
  // `<type> <base64> [comment]` 不同 —— 判重必须先比 destination，再比 algorithm+base64。
  const already = existing
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .some((item) => {
      if (item.length === 0 || item.startsWith('#')) return false;
      const fields = item.split(/\s+/u);
      return fields.length >= 3 && fields[0] === destination && fields[1] === entry.algorithm && fields[2] === entry.base64;
    });
  if (already) return { text: existing, changed: false };
  const base = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  return { text: `${base}${line}\n`, changed: true };
}

/**
 * 从 `known_hosts` 文本里删掉某台机的全部主机键行。
 *
 * @param {string} text - 现有内容。
 * @param {string} host - 主机名或 IP。
 * @param {number} port - 端口。
 * @returns {{ text: string, removed: number }} 新文本与删掉的行数。
 */
export function removeKnownHostsEntry(text, host, port) {
  const existing = String(text ?? '');
  const destination = Number(port) === DEFAULT_SSH_PORT ? String(host) : `[${host}]:${Number(port)}`;
  let removed = 0;
  const kept = existing.split(/\r?\n/u).filter((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return false;
    const [first] = trimmed.split(/\s+/u);
    if (first === destination) {
      removed += 1;
      return false;
    }
    return true;
  });
  if (removed === 0) return { text: existing, removed: 0 };
  return { text: kept.length === 0 ? '' : `${kept.join('\n')}\n`, removed };
}

/**
 * 解析 `authorized_keys` 文本。
 *
 * @param {string} text - 文件内容。
 * @returns {{ type: string, base64: string, comment: string, fingerprint: string }[]} 每一把钥匙。
 */
export function parseAuthorizedKeys(text) {
  const keys = [];
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const parts = splitSshKeyLine(line);
    if (parts === undefined) continue;
    keys.push({ ...parts, fingerprint: keyFingerprint(`${parts.type} ${parts.base64}`) });
  }
  return keys;
}

/**
 * 判断某把公钥是否已在 `authorized_keys` 文本里。
 *
 * 比对 base64 而不是整行：注释不同（例如 `user@host` 变了）不代表是另一把钥匙。
 *
 * @param {string} text - 文件内容。
 * @param {string} publicKey - `<type> <base64> [comment]`。
 * @returns {boolean} 是否已授权。
 */
export function hasAuthorizedKey(text, publicKey) {
  const wanted = splitSshKeyLine(publicKey);
  if (wanted === undefined) return false;
  return parseAuthorizedKeys(text).some((item) => item.base64 === wanted.base64);
}

/**
 * 幂等地追加一把公钥。
 *
 * @param {string} text - 现有内容（可为空串）。
 * @param {string} publicKey - `<type> <base64> [comment]`。
 * @returns {{ text: string, changed: boolean }} 新文本与是否变化。
 */
export function addAuthorizedKey(text, publicKey) {
  const existing = String(text ?? '');
  const wanted = splitSshKeyLine(publicKey);
  if (wanted === undefined) throw new Error(`dsh-ssh: 公钥格式不合法：${String(publicKey).slice(0, 80)}`);
  if (hasAuthorizedKey(existing, publicKey)) return { text: existing, changed: false };
  const line = `${wanted.type} ${wanted.base64}${wanted.comment.length > 0 ? ` ${wanted.comment}` : ''}`;
  const base = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  return { text: `${base}${line}\n`, changed: true };
}

/**
 * 从 `authorized_keys` 文本里删掉一把公钥（按 base64 比对）。
 *
 * @param {string} text - 现有内容。
 * @param {string} publicKey - `<type> <base64> [comment]`。
 * @returns {{ text: string, changed: boolean }} 新文本与是否变化。
 */
export function removeAuthorizedKey(text, publicKey) {
  const existing = String(text ?? '');
  const wanted = splitSshKeyLine(publicKey);
  if (wanted === undefined) return { text: existing, changed: false };
  let changed = false;
  const kept = [];
  for (const line of existing.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const parts = splitSshKeyLine(line);
    if (parts !== undefined && parts.base64 === wanted.base64) {
      changed = true;
      continue;
    }
    kept.push(line);
  }
  if (!changed) return { text: existing, changed: false };
  return { text: kept.length === 0 ? '' : `${kept.join('\n')}\n`, changed: true };
}

/**
 * 渲染 `~/.ssh/config` 里的一段 `Host` 块。
 *
 * 只放「让外部工具能用」必需的字段。`StrictHostKeyChecking accept-new` 是刻意的：首次
 * 连接自动接受主机键（配合 `known_hosts` 已有条目时等于只走校验），避免自动化流程卡在
 * 交互式确认上。
 *
 * @param {{ alias: string, host: string, port: number, user: string, identityFile: string }} options - 块内容。
 * @returns {string} 多行块（不含首尾空行）。
 */
export function renderConfigBlock(options) {
  const lines = [
    `Host ${options.alias}`,
    `    HostName ${options.host}`,
  ];
  if (Number(options.port) !== DEFAULT_SSH_PORT) lines.push(`    Port ${Number(options.port)}`);
  lines.push(`    User ${options.user}`);
  if (typeof options.identityFile === 'string' && options.identityFile.length > 0) {
    lines.push(`    IdentityFile ${options.identityFile}`);
    lines.push('    IdentitiesOnly yes');
  }
  lines.push('    StrictHostKeyChecking accept-new');
  return lines.join('\n');
}

/**
 * 在 `~/.ssh/config` 文本里 upsert 一个 `Host <alias>` 块（按别名替换，不动其它块）。
 *
 * **只返回字符串，由调用方用 `fs.writeFile(..., 'utf8')` 落盘** —— 不要经过 PowerShell
 * 的 `Set-Content -Encoding utf8`，那会写 BOM，而 ssh 解析 BOM 会直接报
 * `Bad configuration option`（真实踩坑）。
 *
 * @param {string} text - 现有 config 内容（可为空串）。
 * @param {string} alias - `Host` 别名。
 * @param {string} block - {@link renderConfigBlock} 的结果。
 * @returns {{ text: string, changed: boolean }} 新文本与是否变化。
 */
export function upsertConfigBlock(text, alias, block) {
  const existing = String(text ?? '');
  const lines = existing.length === 0 ? [] : existing.split(/\r?\n/u);
  /** 每段以 `Host`/`Match` 开头，找到目标别名的起止。 */
  const starts = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(Host|Match)\s+/iu.test(lines[index])) starts.push(index);
  }
  let from = -1;
  let to = -1;
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    const header = lines[start].trim();
    if (/^Host\s+/iu.test(header) && header.split(/\s+/u).slice(1).includes(alias)) {
      from = start;
      to = index + 1 < starts.length ? starts[index + 1] : lines.length;
      break;
    }
  }
  if (from >= 0) {
    const before = lines.slice(0, from);
    const after = lines.slice(to);
    const merged = [...before, ...block.split('\n'), '', ...after];
    return { text: normalizeConfig(merged), changed: normalizeConfig(merged) !== normalizeConfig(lines) };
  }
  const trimmed = existing.trimEnd();
  const base = trimmed.length === 0 ? '' : `${trimmed}\n\n`;
  return { text: `${base}${block}\n`, changed: true };
}

/**
 * 删掉 `~/.ssh/config` 里的某个 `Host <alias>` 块。
 *
 * @param {string} text - 现有内容。
 * @param {string} alias - 别名。
 * @returns {{ text: string, removed: boolean }} 新文本与是否删除。
 */
export function removeConfigBlock(text, alias) {
  const existing = String(text ?? '');
  const lines = existing.length === 0 ? [] : existing.split(/\r?\n/u);
  const starts = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(Host|Match)\s+/iu.test(lines[index])) starts.push(index);
  }
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    const header = lines[start].trim();
    if (!/^Host\s+/iu.test(header) || !header.split(/\s+/u).slice(1).includes(alias)) continue;
    const end = index + 1 < starts.length ? starts[index + 1] : lines.length;
    const merged = [...lines.slice(0, start), ...lines.slice(end)];
    return { text: normalizeConfig(merged), removed: true };
  }
  return { text: existing, removed: false };
}

/**
 * 规范化 config 文本：去掉连续空行、保证以单个换行结尾。
 *
 * @param {string[]} lines - 行数组。
 * @returns {string} 规范化文本。
 */
function normalizeConfig(lines) {
  /** @type {string[]} */
  const kept = [];
  for (const line of lines) {
    if (line.trim().length === 0 && (kept.length === 0 || kept[kept.length - 1].trim().length === 0)) continue;
    kept.push(line.trimEnd());
  }
  while (kept.length > 0 && kept[kept.length - 1].trim().length === 0) kept.pop();
  return kept.length === 0 ? '' : `${kept.join('\n')}\n`;
}

/**
 * 生成一把 ed25519 密钥（OpenSSH 私钥 + `authorized_keys` 公钥行）。
 *
 * 用 `ssh2` 自带的 `utils.generateKeyPairSync`，**不依赖外部 `ssh-keygen`**：本机
 * OpenSSH 可能没装，而 ssh2 是插件的既有依赖。
 *
 * @param {{ comment?: string }} [options] - 公钥注释（默认 `dsh-ssh`）。
 * @returns {Promise<{ privateKey: string, publicKey: string, fingerprint: string }>} 密钥材料。
 */
export async function generateEd25519KeyPair(options = {}) {
  const ssh2 = await loadSsh2();
  // ssh2 是 CJS 包：`await import()` 拿到的是命名空间，`utils` 可能挂在 `default` 上，
  // 也可能被提升到命名空间（取决于 Node 的 cjs-module-lexer 结果），两处都看。
  const utils = ssh2?.utils ?? ssh2?.default?.utils;
  if (utils === undefined || typeof utils.generateKeyPairSync !== 'function') {
    throw new Error('dsh-ssh: 当前 ssh2 版本没有 utils.generateKeyPairSync，无法生成密钥');
  }
  const comment = typeof options.comment === 'string' && options.comment.trim().length > 0 ? options.comment.trim() : 'dsh-ssh';
  const pair = utils.generateKeyPairSync('ed25519');
  let publicKey = String(pair.public ?? '').trim();
  // ssh2 产出的公钥行可能带它自己的注释，统一改成调用方给的，便于识别来源。
  const parts = splitSshKeyLine(publicKey);
  if (parts === undefined) throw new Error('dsh-ssh: ssh2 生成的公钥格式不可识别');
  publicKey = `${parts.type} ${parts.base64} ${comment}`;
  return {
    privateKey: `${String(pair.private ?? '').trimEnd()}\n`,
    publicKey,
    fingerprint: keyFingerprint(publicKey),
  };
}

/**
 * 默认的本地密钥路径：`~/.ssh/dsh_<server>_ed25519`。
 *
 * 放在 `~/.ssh` 而不是插件数据目录，是为了让 `git`/`rsync` 直接可用（它们的默认查找位置
 * 就是 `~/.ssh`），也让用户能自己 `ssh -i` 调试。
 *
 * @param {string} serverName - 服务器档案名。
 * @param {string} homeDir - 本机 home（`os.homedir()`）。
 * @returns {string} 私钥绝对路径。
 */
export function defaultKeyPath(serverName, homeDir) {
  const safe = String(serverName ?? 'server').replace(/[^A-Za-z0-9._-]/gu, '_');
  return `${String(homeDir).replace(/[\\/]+$/u, '')}/.ssh/dsh_${safe}_ed25519`.replace(/\//gu, process.platform === 'win32' ? '\\' : '/');
}

/**
 * 默认的 `~/.ssh/config` 别名：与服务器档案名一致（`ssh <name>` 直接可用）。
 *
 * @param {string} serverName - 档案名。
 * @returns {string} 别名。
 */
export function defaultAlias(serverName) {
  return String(serverName ?? '').trim().replace(/\s+/gu, '-');
}
