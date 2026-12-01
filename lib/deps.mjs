/**
 * 远程 Python 依赖的「先查、再本机下载、再上传、离线安装」流程。
 *
 * ## 为什么不直接在服务器上 `pip install`
 *
 * 实测（2026-12-01，PyPI）：云主机直连 501 KB/s、本机直连 156 KB/s、**本机走系统代理 903 KB/s**、
 * 上传 4.75 MB/s。所以「本机下载 wheel → 上传 → 远端离线安装」通常比服务器自己下载快；
 * 但本机也可能因为代理没生效而更慢，因此保留「本机太慢就回退服务器直连」的判据。
 *
 * ## 设计约束（用户 2026-12-01 明确要求）
 *
 * 1. **先看机器有没有**：已装就直接返回，不下载、不上传；
 * 2. **默认本机下载（走系统代理）再上传**；
 * 3. **本机实在慢才回退**服务器直连；
 * 4. **遇到意外情况就返回**（没有 python / 没有 pip / wheel 平台对不上 / 安装失败）：
 *    带上原始输出，不做无意义重试，也不静默改走别的方案。
 *
 * @module dsh-ssh/lib/deps
 */

/**
 * 本机 Python 解释器的候选路径（按优先级尝试）。
 *
 * 现场（2026-12-01）：本机 `python.exe` 是 Windows 商店占位符（`python -V` 无输出、`pip` 不存在），
 * 直接 `python -m pip download` 会静默失败。所以先按候选列表找**真的能跑 pip** 的解释器，
 * 都找不到就明确回退服务器直连，而不是报一个看不懂的错误。
 *
 * @param {{ configured?: string, env?: Record<string, string | undefined>, platform?: string }} input - 输入。
 * @returns {string[]} 候选解释器命令（去重、保序）。
 */
export function localPythonCandidates({ configured, env = process.env, platform = process.platform } = {}) {
  const out = [];
  const push = (value) => {
    const text = String(value ?? '').trim();
    if (text !== '' && !out.includes(text)) out.push(text);
  };
  push(configured);
  if (platform === 'win32') {
    // DSH 自带 runtime 的 Python（本机实测可用）。
    const home = env.USERPROFILE ?? env.HOME ?? '';
    if (home !== '') push(`${home.replace(/\\/gu, '/')}/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe`);
    push('python');
    push('python3');
  } else {
    push('python3');
    push('python');
  }
  return out;
}

/** 一条依赖流程最多处理多少个包（防止一次调用变成批量安装）。 */
export const MAX_PACKAGES = 32;

/** 单个包名允许的字符（保守：只接受 PyPI 常规包名写法）。 */
const PACKAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/u;

/**
 * 解析并校验包名列表。
 *
 * @param {unknown} input - 逗号/空白分隔的字符串，或字符串数组。
 * @returns {string[]} 合法包名（去重、保序）。
 * @throws {Error} 包名非法或数量超限。
 */
export function parsePackages(input) {
  const raw = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[\s,]+/u) : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = String(item ?? '').trim();
    if (name === '') continue;
    if (!PACKAGE_PATTERN.test(name)) throw new Error(`依赖包名不合法：${JSON.stringify(name)}（只接受 PyPI 包名，不能带版本约束或 URL）`);
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  if (out.length > MAX_PACKAGES) throw new Error(`一次最多处理 ${MAX_PACKAGES} 个依赖包（收到 ${out.length} 个）`);
  return out;
}

/**
 * 从 `python3 -V` 的输出里取主次版本号。
 *
 * @param {string} text - 形如 `Python 3.11.9` 的输出。
 * @returns {{ major: number, minor: number } | null} 版本；解析不到返回 null。
 */
export function parsePythonVersion(text) {
  const match = /Python\s+(\d+)\.(\d+)/u.exec(String(text ?? ''));
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return { major, minor };
}

/**
 * 推断远端平台对应的 pip wheel 平台标签。
 *
 * 只在 Linux x86_64 / aarch64 上给 `manylinux` 标签；其它情况返回空数组，
 * 表示"不要用 `--platform` 限制"（本机就是同一平台时直接下载即可）。
 *
 * @param {{ os: string, arch: string, libc?: string }} input - 平台信息。
 * @returns {string[]} 平台标签列表。
 */
export function wheelPlatformTags({ os, arch }) {
  const normalizedOs = String(os ?? '').toLowerCase();
  const normalizedArch = String(arch ?? '').toLowerCase();
  if (normalizedOs === 'darwin' || normalizedOs === 'macos') {
    // macOS 的 wheel 标签带系统版本：arm64 从 11.0 起，x86_64 用 10.9 兜底（兼容面最大）。
    if (normalizedArch === 'arm64' || normalizedArch === 'aarch64') {
      return ['macosx_11_0_arm64', 'macosx_11_0_universal2', 'macosx_10_9_universal2'];
    }
    if (normalizedArch === 'x86_64') return ['macosx_10_9_x86_64', 'macosx_10_9_universal2'];
    return [];
  }
  if (normalizedOs !== 'linux') return [];
  const archMap = {
    x86_64: ['manylinux2014_x86_64', 'manylinux_2_17_x86_64', 'manylinux2010_x86_64', 'manylinux1_x86_64', 'x86_64'],
    amd64: ['manylinux2014_x86_64', 'manylinux_2_17_x86_64', 'manylinux2010_x86_64', 'x86_64'],
    aarch64: ['manylinux2014_aarch64', 'manylinux_2_17_aarch64', 'aarch64'],
    arm64: ['manylinux2014_aarch64', 'manylinux_2_17_aarch64', 'aarch64'],
  };
  return archMap[normalizedArch] ?? [];
}

/**
 * 生成**本机** `pip download` 的参数（为远端平台准备 wheel）。
 *
 * @param {{ packages: string[], destDir: string, python: { major: number, minor: number }, platformTags: string[] }} input - 参数。
 * @returns {string[]} pip 参数列表（不含 `python -m pip`）。
 */
export function buildLocalPipDownloadArgs({ packages, destDir, python, platformTags }) {
  const args = ['download', '--dest', destDir, '--only-binary', ':all:', '--no-input'];
  if (Array.isArray(platformTags) && platformTags.length > 0) {
    // 跨平台下载：pip 一次只接受一个 --platform，按最兼容的开始试（调用方负责回退）。
    args.push('--platform', platformTags[0]);
    args.push('--python-version', `${python.major}.${python.minor}`);
    args.push('--implementation', 'cp');
    args.push('--abi', `cp${python.major}${python.minor}`);
  }
  args.push(...packages);
  return args;
}

/**
 * 生成**远端**离线安装的命令参数（用上传的 wheelhouse，不联网）。
 *
 * @param {{ packages: string[], wheelDir: string }} input - 参数。
 * @returns {string[]} pip 参数列表。
 */
export function buildRemoteOfflineInstallArgs({ packages, wheelDir }) {
  return ['-m', 'pip', 'install', '--no-index', '--no-input', '--disable-pip-version-check', '--find-links', wheelDir, ...packages];
}

/**
 * 判断「本机下载」是否值得继续：速度低于阈值就回退服务器直连。
 *
 * 与 `ssh_fetch` 共用同一套判据（`isLocalDownloadTooSlow`），避免两处阈值不一致。
 *
 * @param {{ bytesPerSec: number, bytes?: number, floorBytesPerSec?: number }} input - 实测速度。
 * @returns {boolean} true = 本机太慢，应回退。
 */
export { isLocalDownloadTooSlow } from './proxy.mjs';

/**
 * 依赖流程的终态判读：把远端 `pip install` 的输出归类成可执行的结论。
 *
 * @param {{ exitCode: number, stdout: string, stderr: string }} result - 执行结果。
 * @returns {{ ok: boolean, reason: string }} 结论。
 */
export function classifyPipInstall({ exitCode, stdout, stderr }) {
  const text = `${stdout ?? ''}\n${stderr ?? ''}`;
  if (exitCode === 0) {
    if (/Successfully installed/u.test(text)) return { ok: true, reason: 'installed' };
    if (/Requirement already satisfied/u.test(text)) return { ok: true, reason: 'already-satisfied' };
    return { ok: true, reason: 'no-op' };
  }
  if (/No matching distribution found|Could not find a version/u.test(text)) {
    return { ok: false, reason: 'wheel-mismatch' };
  }
  if (/No module named pip|pip: command not found/u.test(text)) return { ok: false, reason: 'no-pip' };
  if (/Permission denied|not permitted/u.test(text)) return { ok: false, reason: 'permission' };
  if (/No space left on device/u.test(text)) return { ok: false, reason: 'disk-full' };
  return { ok: false, reason: 'unknown' };
}

/**
 * 把终态原因翻译成给人/给模型看的一句话（含下一步动作）。
 *
 * @param {string} reason - `classifyPipInstall` 的原因。
 * @returns {string} 建议。
 */
export function describeInstallFailure(reason) {
  switch (reason) {
    case 'wheel-mismatch':
      return '远端 Python 版本/架构与下载的 wheel 不匹配：先确认远端 `python3 -V` 与 `uname -m`，'
        + '再按对应平台重下（或让远端自己 `pip install`，但通常更慢）。';
    case 'no-pip':
      return '远端没有可用的 pip：先装 pip（`python3 -m ensurepip --upgrade`）再重试，或改用系统包管理器。';
    case 'permission':
      return '远端没有写入权限：改用虚拟环境（`python3 -m venv`）或加 `--user`。';
    case 'disk-full':
      return '远端磁盘已满：先清理再安装，不要重试同一条命令。';
    default:
      return '安装失败原因不明：把上面 stderr 原文贴出来再判断，不要盲目重试。';
  }
}

/**
 * 从 `pip download` 的产物目录统计字节数（判断"下载了多少"）。
 *
 * @param {Array<{ size: number }>} files - 文件清单。
 * @returns {number} 总字节数。
 */
export function totalBytes(files) {
  let sum = 0;
  for (const file of Array.isArray(files) ? files : []) {
    const size = Number(file?.size);
    if (Number.isFinite(size) && size > 0) sum += size;
  }
  return sum;
}

/**
 * 只接受**已检查过**的依赖结论：`check` 步骤的结果决定是否需要安装。
 *
 * @param {{ packages: string[], present: string[] }} input - 检查结果。
 * @returns {{ missing: string[], present: string[] }} 缺失与已有。
 */
export function splitByPresence({ packages, present }) {
  const have = new Set((Array.isArray(present) ? present : []).map((name) => String(name).toLowerCase()));
  const missing = [];
  const found = [];
  for (const name of Array.isArray(packages) ? packages : []) {
    if (have.has(String(name).toLowerCase())) found.push(name);
    else missing.push(name);
  }
  return { missing, present: found };
}
