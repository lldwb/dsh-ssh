/**
 * `known_hosts` 的解析与判定 —— 插件自己连服务器时用来校验主机键。
 *
 * ## 为什么需要它
 *
 * `ssh2` 在**不传 `hostVerifier` 时不做任何主机键校验**：服务器出示什么键都接受，中间人
 * 可以静默接管连接（2026-12-06 评估确认插件此前一直如此）。`ssh_setup` 只解决了「让外部
 * 工具（git/rsync/git-annex）信任主机键」，插件自己的连接并没有跟进。
 *
 * ## 策略（与 OpenSSH 对齐）
 *
 * | 策略 | 行为 |
 * |---|---|
 * | `off` | 不校验（旧行为；只在明确要求时使用） |
 * | `accept-new`（默认） | 未知主机：把主机键写进 `known_hosts` 后放行（TOFU）；已知主机但键不同：**拒绝** |
 * | `strict` | 未知主机也拒绝 |
 *
 * 默认 `accept-new` 是刻意的：它不破坏「第一次连一台新机器」的正常流程，但一旦某台机器的
 * 键被换掉（重装系统 / 中间人），连接会失败并给出可执行的修复指引 —— 这与 OpenSSH 的
 * 提示语义一致。
 *
 * 本模块**不导入 `ssh.mjs`**（避免循环依赖），也不读文件：调用方传入文本与路径。
 *
 * @module dsh-ssh/lib/hostkeys
 */

import { createHash, createHmac } from 'node:crypto';

/** 默认 SSH 端口。`known_hosts` 里 22 端口用裸主机名，其它端口用 `[host]:port`。 */
export const DEFAULT_SSH_PORT = 22;

/** 本模块支持的主机键策略。 */
export const HOST_KEY_POLICIES = Object.freeze(['off', 'accept-new', 'strict']);

/**
 * 拼 `known_hosts` 里「目标」那一栏（第一段）。
 *
 * @param {string} host - 主机名或 IP。
 * @param {number} [port] - 端口。
 * @returns {string} `host` 或 `[host]:port`。
 */
export function knownHostsDestination(host, port = DEFAULT_SSH_PORT) {
  const numeric = Number(port);
  return numeric === DEFAULT_SSH_PORT ? String(host) : `[${host}]:${numeric}`;
}

/**
 * 生成一条 `known_hosts` 记录（不含换行）。
 *
 * @param {string} host - 主机名或 IP。
 * @param {number} port - 端口。
 * @param {string} algorithm - 算法名（`ssh-ed25519` 等）。
 * @param {string} base64 - 主机键 base64。
 * @returns {string} 一行记录。
 */
export function formatKnownHostsLine(host, port, algorithm, base64) {
  return `${knownHostsDestination(host, port)} ${algorithm} ${base64}`;
}

/**
 * 拆 `known_hosts` 的一行。
 *
 * 兼容三种形态：
 * - 明文：`host ssh-ed25519 AAAA` / `[host]:2222 ssh-ed25519 AAAA`
 * - 哈希：`|1|<b64 salt>|<b64 hmac> ssh-ed25519 AAAA`（OpenSSH `HashKnownHosts yes`）
 * - 多目标：`host1,host2 ssh-ed25519 AAAA`、带否定 `!host`
 *
 * @param {string} line - 一行文本。
 * @returns {{ patterns: string[], algorithm: string, base64: string } | undefined} 拆解结果；注释/空行/坏行返回 undefined。
 */
export function parseKnownHostsLine(line) {
  const text = String(line ?? '').trim();
  if (text.length === 0 || text.startsWith('#')) return undefined;
  const fields = text.split(/\s+/u);
  if (fields.length < 3) return undefined;
  const patterns = fields[0].split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  if (patterns.length === 0) return undefined;
  return { patterns, algorithm: fields[1], base64: fields[2] };
}

/**
 * 单个 pattern 是否匹配目标（支持 `|1|salt|hash` 哈希写法）。
 *
 * OpenSSH 的哈希写法：`HMAC-SHA1(salt, destination)`，其中 destination 就是
 * `knownHostsDestination()` 的输出（`host` 或 `[host]:port`）。
 *
 * @param {string} pattern - 单个 pattern（`host` / `[host]:port` / `|1|salt|hmac`）。
 * @param {string} host - 主机名或 IP。
 * @param {number} port - 端口。
 * @returns {boolean} 是否匹配。
 */
export function patternMatches(pattern, host, port) {
  const raw = String(pattern ?? '');
  if (raw.length === 0) return false;
  const destination = knownHostsDestination(host, port);
  if (!raw.startsWith('|')) {
    // 大小写不敏感：主机名在 DNS 里本来就不区分大小写。
    return raw.toLowerCase() === destination.toLowerCase();
  }
  const parts = raw.split('|');
  // ['', '1', saltB64, hmacB64]
  if (parts.length !== 4 || parts[1] !== '1') return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[2], 'base64');
    expected = Buffer.from(parts[3], 'base64');
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length === 0) return false;
  const actual = createHmac('sha1', salt).update(destination).digest();
  return actual.length === expected.length && actual.equals(expected);
}

/**
 * 找出 `known_hosts` 文本里与目标主机相关的全部条目。
 *
 * @param {string} text - 文件内容。
 * @param {string} host - 主机名或 IP。
 * @param {number} port - 端口。
 * @returns {{ algorithm: string, base64: string, line: string }[]} 命中的条目（可能为空）。
 */
export function findKnownHostsEntries(text, host, port) {
  const entries = [];
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    const parsed = parseKnownHostsLine(line);
    if (parsed === undefined) continue;
    const matched = parsed.patterns.some((pattern) => {
      if (pattern.startsWith('!')) return false;
      return patternMatches(pattern, host, port);
    });
    if (matched) entries.push({ algorithm: parsed.algorithm, base64: parsed.base64, line: line.trim() });
  }
  return entries;
}

/**
 * 算 OpenSSH 风格的密钥指纹 `SHA256:<base64 无填充>`。
 *
 * @param {string} base64 - 公钥/主机键的 base64。
 * @returns {string} 指纹；无效输入返回空串。
 */
export function fingerprintOfBase64(base64) {
  if (typeof base64 !== 'string' || base64.length === 0) return '';
  // Node 的 base64 解码会**静默忽略**非法字符（'not base64!!' 也能解出字节），
  // 于是垃圾输入会得到看起来正常的指纹 —— 那会让拒绝信息里的指纹是错的。先严格校验字符集。
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(base64)) return '';
  const blob = Buffer.from(base64, 'base64');
  if (blob.length === 0) return '';
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/u, '')}`;
}

/**
 * 从 SSH 线格式的公钥 blob 里读出算法名。
 *
 * ssh2 的 `hostVerifier` 只给原始 blob，不给算法名，而 `known_hosts` 行需要它。
 *
 * @param {Buffer} blob - 原始公钥 blob。
 * @returns {string} 算法名；解析失败返回空串。
 */
export function algorithmOfKeyBlob(blob) {
  if (!Buffer.isBuffer(blob) || blob.length < 4) return '';
  const length = blob.readUInt32BE(0);
  if (length === 0 || length > 64 || 4 + length > blob.length) return '';
  return blob.subarray(4, 4 + length).toString('utf8');
}

/**
 * 依据策略判定一个主机键。
 *
 * @param {object} input - 输入。
 * @param {string} input.text - 当前 `known_hosts` 内容。
 * @param {string} input.host - 主机名或 IP。
 * @param {number} input.port - 端口。
 * @param {string} input.algorithm - 服务器出示的主机键算法。
 * @param {string} input.base64 - 服务器出示的主机键 base64。
 * @param {string} input.policy - `off` / `accept-new` / `strict`。
 * @param {string} [input.filePath] - `known_hosts` 路径（只用于拼提示，不读文件）。
 * @returns {{ action: 'accept' | 'add' | 'reject', reason: string, text?: string }} 判定。
 */
export function verdictForHostKey(input) {
  const policy = HOST_KEY_POLICIES.includes(String(input?.policy)) ? String(input.policy) : 'accept-new';
  if (policy === 'off') return { action: 'accept', reason: '' };

  const destination = knownHostsDestination(input.host, input.port);
  const entries = findKnownHostsEntries(input.text ?? '', input.host, input.port);
  const mine = `${input.algorithm} ${input.base64}`;

  if (entries.length === 0) {
    if (policy === 'strict') {
      return {
        action: 'reject',
        reason: `主机键未受信任：\`${destination}\` 不在 known_hosts 里（hostKeyPolicy=strict）。`
          + `确认这是你要连的机器后，用 \`ssh_setup { action: "apply" }\` 或 \`ssh-keyscan\` 把它的主机键写入 known_hosts。`,
      };
    }
    const added = addKnownHostsEntry(input.text ?? '', {
      host: input.host,
      port: input.port,
      algorithm: input.algorithm,
      base64: input.base64,
    });
    return { action: 'add', reason: '', text: added.text };
  }

  const matched = entries.some((entry) => entry.algorithm === input.algorithm && entry.base64 === input.base64);
  if (matched) return { action: 'accept', reason: '' };

  const expected = entries
    .map((entry) => `${entry.algorithm} ${fingerprintOfBase64(entry.base64)}`)
    .join('、');
  return {
    action: 'reject',
    reason: `⚠️ 主机键与 known_hosts 记录不符：\`${destination}\`\n`
      + `- 服务器出示：${mine.split(' ')[0]} ${fingerprintOfBase64(input.base64)}\n`
      + `- known_hosts：${expected}\n`
      + '这可能意味着（a）机器重装/换了主机键，或（b）有人在进行中间人攻击。\n'
      + `确认无误后：删掉 known_hosts 里 \`${destination}\` 的相关行（或用 \`ssh_setup { action: "revoke", keepKnownHosts: false }\` 再 \`apply\`），然后重连。`,
  };
}

/**
 * 把一条主机键追加进 `known_hosts` 文本（同一把键不重复写）。
 *
 * 同一台机器换过主机键（重装系统）时，旧行保留、新行追加 —— 与 OpenSSH 的行为一致，
 * **不**替用户删旧行（删旧行必须由人确认，见 `verdictForHostKey` 的拒绝提示）。
 *
 * @param {string} text - 现有内容（可为空串）。
 * @param {{ host: string, port: number, algorithm: string, base64: string }} entry - 要写入的主机键。
 * @returns {{ text: string, changed: boolean }} 新文本与是否变化。
 */
export function addKnownHostsEntry(text, entry) {
  const existing = String(text ?? '');
  const destination = knownHostsDestination(entry.host, entry.port);
  const already = existing
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .some((item) => {
      const parsed = parseKnownHostsLine(item);
      if (parsed === undefined) return false;
      const sameDestination = parsed.patterns.some((pattern) => patternMatches(pattern, entry.host, entry.port));
      return sameDestination && parsed.algorithm === entry.algorithm && parsed.base64 === entry.base64;
    });
  if (already) return { text: existing, changed: false };
  const line = formatKnownHostsLine(entry.host, entry.port, entry.algorithm, entry.base64);
  const base = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  return { text: `${base}${line}\n`, changed: true };
}

/**
 * 从 `known_hosts` 文本里删掉某台机的全部主机键行（支持明文与哈希写法）。
 *
 * @param {string} text - 现有内容。
 * @param {string} host - 主机名或 IP。
 * @param {number} port - 端口。
 * @returns {{ text: string, removed: number }} 新文本与删掉的行数。
 */
export function removeKnownHostsEntry(text, host, port) {
  const existing = String(text ?? '');
  let removed = 0;
  const kept = [];
  for (const line of existing.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const parsed = parseKnownHostsLine(line);
    const matched = parsed !== undefined && parsed.patterns.some((pattern) => !pattern.startsWith('!') && patternMatches(pattern, host, port));
    if (matched) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  if (removed === 0) return { text: existing, removed: 0 };
  return { text: kept.length === 0 ? '' : `${kept.join('\n')}\n`, removed };
}
