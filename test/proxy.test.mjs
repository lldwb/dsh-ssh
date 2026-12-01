/**
 * 本机下载层（系统代理 / 判速 / 格式化）的纯函数测试。
 *
 * 现场依据（2026-12-01，PyPI 55MB wheel）：本机直连 156 KB/s、走系统代理 903 KB/s、
 * 上传到云 GPU 4.75 MB/s、云主机直连 501 KB/s —— 所以「本机走代理再上传」默认最优，
 * 只有本机确实太慢时才回退服务器直连。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SPEED_DECISION_MIN_BYTES,
  bypassProxy,
  humanBytes,
  isLocalDownloadTooSlow,
  normalizeProxyUrl,
  proxyFromEnv,
  resetProxyCache,
} from '../lib/proxy.mjs';

test('normalizeProxyUrl：补 scheme，已有 scheme 原样保留', () => {
  assert.equal(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl(''), '');
  assert.equal(normalizeProxyUrl('  '), '');
});

test('proxyFromEnv：HTTPS_PROXY 优先，其次是 HTTP_PROXY 与小写变体', () => {
  assert.deepEqual(proxyFromEnv({ HTTPS_PROXY: '127.0.0.1:7890' }), { url: 'http://127.0.0.1:7890', source: 'env:HTTPS_PROXY' });
  assert.deepEqual(proxyFromEnv({ https_proxy: 'http://a:1' }), { url: 'http://a:1', source: 'env:https_proxy' });
  assert.deepEqual(proxyFromEnv({ HTTP_PROXY: 'http://b:2' }), { url: 'http://b:2', source: 'env:HTTP_PROXY' });
  assert.deepEqual(proxyFromEnv({}), { url: '', source: '' });
});

test('bypassProxy：* / 域名后缀 / 精确主机名', () => {
  assert.equal(bypassProxy('pypi.org', '*'), true);
  assert.equal(bypassProxy('files.pythonhosted.org', '.pythonhosted.org'), true);
  assert.equal(bypassProxy('pypi.org', 'localhost,127.0.0.1'), false);
  assert.equal(bypassProxy('pypi.org', ''), false);
  assert.equal(bypassProxy('', '*'), false);
});

test('isLocalDownloadTooSlow：样本太小不判速；阈值为 0 永不回退', () => {
  // 小文件（< 512KB）本地中转本来就是瞬时的，测出来的速度没意义 → 不回退。
  assert.equal(isLocalDownloadTooSlow({ bytesPerSec: 1, bytes: 1024, floorBytesPerSec: 256 * 1024 }), false);
  // 大文件且慢 → 回退。
  assert.equal(isLocalDownloadTooSlow({ bytesPerSec: 100 * 1024, bytes: SPEED_DECISION_MIN_BYTES + 1, floorBytesPerSec: 256 * 1024 }), true);
  // 大文件且快 → 不回退。
  assert.equal(isLocalDownloadTooSlow({ bytesPerSec: 2 * 1024 * 1024, bytes: 10 * 1024 * 1024, floorBytesPerSec: 256 * 1024 }), false);
  // 阈值为 0 = 明确要求"永不用服务器直连"。
  assert.equal(isLocalDownloadTooSlow({ bytesPerSec: 1, bytes: 10 * 1024 * 1024, floorBytesPerSec: 0 }), false);
});

test('humanBytes：常见量级', () => {
  assert.equal(humanBytes(0), '0 B');
  assert.equal(humanBytes(999), '999 B');
  assert.equal(humanBytes(1536), '1.5 KB');
  assert.equal(humanBytes(5 * 1024 * 1024), '5.0 MB');
});

test('resetProxyCache 可重复调用（缓存清理不抛错）', () => {
  resetProxyCache();
  resetProxyCache();
});
