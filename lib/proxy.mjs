/**
 * 本机下载用的系统代理解析与带速度统计的下载。
 *
 * ## 为什么需要它
 *
 * `ssh_fetch` 默认走 local-relay（本机下载 → SFTP 上传）。实测（2026-12-01，PyPI 55MB wheel）：
 *
 * | 路径 | 速度 | 55MB 预计 |
 * |---|---|---|
 * | 本机直连 | 156 KB/s | ~350s |
 * | 本机走系统代理 | 903 KB/s | ~61s |
 * | 上传到云 GPU | 4.75 MB/s | ~12s |
 * | 云主机直连 PyPI | 501 KB/s | 110s |
 *
 * 也就是说：**本机走代理再上传（~73s）比服务器直连（110s）更快**；但不走代理反而慢三倍。
 * 所以本机下载必须默认使用系统代理，并在「本地太慢」时才回退服务器直连。
 *
 * @module dsh-ssh/lib/proxy
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** 代理探测的缓存时长：设置页/系统代理改动后最多 60 秒生效。 */
const PROXY_CACHE_MS = 60_000;

/** @type {{ at: number, value: { url: string, source: string } } | null} */
let cache = null;

/**
 * 从 `NO_PROXY` 判断一个主机是否应绕过代理（只做常见写法的最小匹配）。
 *
 * @param {string} hostname - 目标主机名。
 * @param {string} noProxy - NO_PROXY 的值。
 * @returns {boolean} true = 直连。
 */
export function bypassProxy(hostname, noProxy) {
  if (typeof hostname !== 'string' || hostname === '') return false;
  if (typeof noProxy !== 'string' || noProxy.trim() === '') return false;
  const host = hostname.toLowerCase();
  for (const raw of noProxy.split(',')) {
    const item = raw.trim().toLowerCase();
    if (item === '') continue;
    if (item === '*') return true;
    const plain = item.replace(/^\./u, '');
    if (host === plain || host.endsWith(`.${plain}`)) return true;
  }
  return false;
}

/**
 * 解析环境变量里的代理（`HTTPS_PROXY` / `https_proxy` 优先，其次 `HTTP_PROXY`）。
 *
 * @param {NodeJS.ProcessEnv} [env] - 环境变量。
 * @returns {{ url: string, source: string }} 代理 URL 与来源；没有时 url 为空。
 */
export function proxyFromEnv(env = process.env) {
  const candidates = [
    ['HTTPS_PROXY', env.HTTPS_PROXY],
    ['https_proxy', env.https_proxy],
    ['HTTP_PROXY', env.HTTP_PROXY],
    ['http_proxy', env.http_proxy],
  ];
  for (const [name, value] of candidates) {
    if (typeof value === 'string' && value.trim() !== '') {
      return { url: normalizeProxyUrl(value.trim()), source: `env:${name}` };
    }
  }
  return { url: '', source: '' };
}

/**
 * 把 `127.0.0.1:7890` 这类写法补成带 scheme 的 URL。
 *
 * @param {string} value - 原始代理值。
 * @returns {string} 规范化后的代理 URL。
 */
export function normalizeProxyUrl(value) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(text)) return text;
  return `http://${text}`;
}

/**
 * 读 Windows 系统代理（HKCU\\...\\Internet Settings 的 ProxyEnable / ProxyServer）。
 *
 * 用 `reg.exe query` 而不是环境变量：Windows 的系统代理**不**写进进程环境变量，
 * 只有读注册表才拿得到（本机实测：IE 设置里开着 127.0.0.1:7890，环境变量却是空的）。
 *
 * @returns {Promise<{ url: string, source: string }>} 代理 URL 与来源。
 */
async function proxyFromWindowsRegistry() {
  if (process.platform !== 'win32') return { url: '', source: '' };
  const readKey = () =>
    new Promise((resolve) => {
      execFile(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { windowsHide: true, timeout: 3000 },
        (error, stdout) => resolve(error === null ? String(stdout) : ''),
      );
    });
  const text = await readKey();
  if (text === '') return { url: '', source: '' };
  const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/u.test(text);
  if (!enabled) return { url: '', source: '' };
  const match = /ProxyServer\s+REG_SZ\s+(\S+)/u.exec(text);
  if (match === null) return { url: '', source: '' };
  let server = match[1].trim();
  // `ProxyServer` 可能是 `host:port`，也可能是 `http=host:port;https=host:port`。
  if (server.includes('=')) {
    const parts = new Map(server.split(';').filter(Boolean).map((piece) => {
      const [scheme, address] = piece.split('=');
      return [String(scheme).toLowerCase(), address];
    }));
    server = parts.get('https') ?? parts.get('http') ?? '';
  }
  if (server === '') return { url: '', source: '' };
  return { url: normalizeProxyUrl(server), source: 'windows-registry' };
}

/**
 * 解析本机下载应使用的代理。
 *
 * 顺序：配置里手动指定的 `proxyUrl` → 环境变量 → Windows 系统代理。结果缓存 60 秒。
 *
 * @param {{ manual?: string, enabled?: boolean, force?: boolean }} [options] - 解析选项。
 * @returns {Promise<{ url: string, source: string }>} 代理 URL 与来源；url 为空表示直连。
 */
export async function resolveSystemProxy(options = {}) {
  if (options.enabled === false) return { url: '', source: 'disabled' };
  const manual = typeof options.manual === 'string' ? options.manual.trim() : '';
  if (manual !== '') return { url: normalizeProxyUrl(manual), source: 'config:proxyUrl' };

  const now = Date.now();
  if (options.force !== true && cache !== null && now - cache.at < PROXY_CACHE_MS) return cache.value;

  let value = proxyFromEnv();
  if (value.url === '') value = await proxyFromWindowsRegistry();
  cache = { at: now, value };
  return value;
}

/** 清空代理缓存（测试用）。 */
export function resetProxyCache() {
  cache = null;
}

/**
 * 本机是否有 `curl` 可用（Windows 10+/macOS/Linux 通常自带）。
 *
 * @returns {Promise<boolean>} true = 可用。
 */
export async function hasCurl() {
  return await new Promise((resolve) => {
    execFile('curl', ['--version'], { windowsHide: true, timeout: 3000 }, (error) => resolve(error === null));
  });
}

/**
 * 用 curl 下载 URL 到临时文件（支持代理），并返回实际速度。
 *
 * 用 curl 而不是 `fetch`：它能直接吃命令行代理、跟随重定向、失败时给出可读原因，
 * 而且本机 Node 的 fetch 在系统代理开着时不走代理（undici 默认直连）。
 *
 * @param {string} url - 绝对 http(s) URL。
 * @param {{ timeoutMs?: number, proxyUrl?: string }} [options] - 选项。
 * @returns {Promise<{ file: string, bytes: number, ms: number, bytesPerSec: number, cleanup: () => Promise<void> }>} 下载结果。
 * @throws {Error} 下载失败或超时。
 */
export async function downloadWithCurl(url, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : 600000;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-ssh-fetch-'));
  const file = path.join(dir, 'download.bin');
  const args = ['-sSL', '--fail', '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))), '-o', file];
  if (typeof options.proxyUrl === 'string' && options.proxyUrl !== '') args.push('--proxy', options.proxyUrl);
  args.push(url);
  const started = Date.now();
  try {
    await new Promise((resolve, reject) => {
      execFile('curl', args, { windowsHide: true, timeout: timeoutMs + 5000 }, (error, stdout, stderr) => {
        if (error !== null) {
          const detail = String(stderr ?? '').trim().slice(0, 400) || error.message;
          reject(new Error(`本机下载失败（curl）：${detail}`));
          return;
        }
        resolve();
      });
    });
    const stats = await fsp.stat(file);
    const ms = Math.max(1, Date.now() - started);
    return {
      file,
      bytes: stats.size,
      ms,
      bytesPerSec: Math.round((stats.size / ms) * 1000),
      cleanup: async () => {
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    if (error instanceof Error && /timed? ?out|max-time/iu.test(error.message)) {
      throw new Error(`本机下载超时（${Math.round(timeoutMs / 1000)} 秒）：${url}`);
    }
    throw error;
  }
}

/**
 * 把字节数格式化成可读字符串。
 *
 * @param {number} bytes - 字节数。
 * @returns {string} 形如 `12.3 MB`。
 */
export function humanBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size >= 100 || index === 0 ? Math.round(size) : size.toFixed(1)} ${units[index]}`;
}

/** 判速的最小样本：小于它的小文件，本地中转本来就是瞬时的，测出来的速度没有意义。 */
export const SPEED_DECISION_MIN_BYTES = 512 * 1024;

/**
 * 判定「本机下载是不是太慢、值得回退服务器直连」。
 *
 * 三条硬条件：① 阈值 > 0（= 允许回退）；② 样本够大（≥ 512KB，小文件不判速）；
 * ③ 实测速度低于阈值。
 *
 * @param {{ bytesPerSec: number, floorBytesPerSec?: number, bytes?: number }} input - 本机实测速度、阈值、样本字节数。
 * @returns {boolean} true = 太慢，应尝试回退。
 */
export function isLocalDownloadTooSlow({ bytesPerSec, floorBytesPerSec, bytes }) {
  const floor = Number.isFinite(floorBytesPerSec) ? Number(floorBytesPerSec) : 256 * 1024;
  if (floor <= 0) return false;
  const sample = Number.isFinite(bytes) ? Number(bytes) : Number.POSITIVE_INFINITY;
  if (sample < SPEED_DECISION_MIN_BYTES) return false;
  const actual = Number.isFinite(bytesPerSec) ? Number(bytesPerSec) : 0;
  return actual < floor;
}

/** 供测试：临时文件目录是否存在（避免误留）。 */
export function tempDirOf(file) {
  return path.dirname(file);
}
