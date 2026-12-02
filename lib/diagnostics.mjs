/**
 * 错误诊断与建议（纯函数，便于离线单测）。
 *
 * 现场依据（会话 `8aa0c69b`，473 次 SSH 调用 / 21 次失败）：
 *
 * 1. **服务器名打错**：`there is no server named "lldwb-nas-ip". Known servers: lldwb-nas, …`
 *    —— 名字只差一个后缀，但报错只给全量清单，模型只能重试或猜。应直接给最近的那个名字。
 * 2. **`ssh2` 依赖缺失**：`ENOENT … plugins/dsh-ssh/node_modules/.pnpm/ssh2@1.17.0/node_modules/ssh2/…`
 *    —— 这条发生在**部署目录是拷贝、依赖未就位**时；而原提示让人"在 dsh-ssh 包目录里 pnpm install"，
 *    用户实际该处理的是 profile 里那份部署拷贝（或改用 junction）。
 * 3. **同一台主机存了两份档案**（`lldwb-nas` 与 `100.72.122.57:32422`）：行为不一致，
 *    且排查时容易误以为是两台机器。
 *
 * @module dsh-ssh/lib/diagnostics
 */

/**
 * 编辑距离（Levenshtein），用于"最接近的名字"建议。
 *
 * @param {string} left - 第一个字符串。
 * @param {string} right - 第二个字符串。
 * @returns {number} 距离。
 */
export function editDistance(left, right) {
  const a = String(left ?? '');
  const b = String(right ?? '');
  if (a === b) return 0;
  if (a === '') return b.length;
  if (b === '') return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * 从已知服务器名里挑最接近的一个（编辑距离足够近才算建议）。
 *
 * @param {string} requested - 用户/模型给的名字。
 * @param {string[]} known - 已知名字。
 * @returns {string} 建议的名字；没有足够接近的返回空串。
 */
export function suggestServerName(requested, known) {
  const wanted = String(requested ?? '').trim().toLowerCase();
  if (wanted === '') return '';
  let best = '';
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const name of Array.isArray(known) ? known : []) {
    const candidate = String(name ?? '').trim();
    if (candidate === '') continue;
    const distance = editDistance(wanted, candidate.toLowerCase());
    if (distance < bestDistance) { bestDistance = distance; best = candidate; }
  }
  // 阈值：允许 2 个字符的差异（例如 `nas-ip` 与 `nas` 差 3 就足够接近，
  // 但 `a` 与 `b` 这种也无意义），并且不能把短名字的建议拉得离谱。
  const limit = Math.max(2, Math.floor(wanted.length / 3) + 1);
  return bestDistance <= limit ? best : '';
}

/**
 * 渲染「找不到服务器」的可执行错误。
 *
 * @param {string} requested - 请求的名字。
 * @param {string[]} known - 已保存的名字。
 * @returns {string} 错误文本。
 */
export function unknownServerMessage(requested, known) {
  const list = (Array.isArray(known) ? known : []).map((name) => String(name)).filter((name) => name !== '');
  const suggestion = suggestServerName(requested, list);
  const head = `there is no server named ${JSON.stringify(requested)}.`;
  const hint = suggestion === ''
    ? ''
    : ` Did you mean ${JSON.stringify(suggestion)}?`;
  const tail = list.length === 0
    ? ' No servers are saved yet: create one with `ssh_host { action: "add", … }`.'
    : ` Known servers: ${list.join(', ')}.`;
  return `${head}${hint}${tail}`;
}

/**
 * 诊断 `ssh2` 加载失败：区分「源代码目录」与「profile 里的部署拷贝」。
 *
 * @param {{ error?: unknown, packageDir?: string, profilePluginsDir?: string }} input - 事实。
 * @returns {{ message: string, kind: 'source' | 'deployed' | 'unknown' }} 诊断。
 */
export function explainSsh2Failure({ error, packageDir, profilePluginsDir } = {}) {
  const detail = error instanceof Error ? error.message : String(error ?? '');
  const dir = String(packageDir ?? '').replace(/\\/g, '/');
  const deployed = String(profilePluginsDir ?? '').replace(/\\/g, '/');
  const isDeployedCopy = dir !== '' && deployed !== '' && dir.toLowerCase().startsWith(deployed.toLowerCase());
  if (isDeployedCopy) {
    return {
      kind: 'deployed',
      message:
        'dsh-ssh: the `ssh2` dependency is missing in the **deployed copy** under the profile '
        + `(${dir}). This happens when the plugin was copied into the profile instead of linked, and its `
        + '`node_modules` did not come along. '
        + 'Fix: either reinstall the plugin from its source directory so the profile uses a junction '
        + '(`plugin_manager { action: "install_bundle", target: "<plugin source dir>" }`), '
        + 'or run `pnpm install --prod` inside that deployed directory. '
        + `Underlying error: ${detail}`,
    };
  }
  return {
    kind: isDeployedCopy ? 'deployed' : (dir === '' ? 'unknown' : 'source'),
    message:
      'dsh-ssh: the `ssh2` dependency is not installed. '
      + `Run \`pnpm install\` (or \`npm install\`) inside ${dir === '' ? 'the dsh-ssh package directory' : dir}, then retry. `
      + `Underlying error: ${detail}`,
  };
}

/**
 * 找「同一台主机存了多个档案」的情况（按 host+port 归组）。
 *
 * @param {Array<{ name: string, host?: string, port?: number }>} profiles - 服务器档案。
 * @returns {Array<{ host: string, port: number, names: string[] }>} 重复组。
 */
export function duplicateHostProfiles(profiles) {
  const groups = new Map();
  for (const profile of Array.isArray(profiles) ? profiles : []) {
    const host = typeof profile?.host === 'string' ? profile.host.trim().toLowerCase() : '';
    if (host === '') continue;
    const port = Number.isSafeInteger(profile?.port) ? profile.port : 22;
    const key = `${host}:${port}`;
    const names = groups.get(key) ?? [];
    const name = typeof profile?.name === 'string' ? profile.name : '';
    if (name !== '') names.push(name);
    groups.set(key, names);
  }
  const out = [];
  for (const [key, names] of groups) {
    if (names.length < 2) continue;
    const [host, portText] = key.split(':');
    out.push({ host, port: Number(portText) || 22, names });
  }
  return out;
}
