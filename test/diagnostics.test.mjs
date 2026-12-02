/**
 * 错误诊断纯函数测试（1.35.0）。
 *
 * 现场依据（会话 `8aa0c69b`，473 次 SSH 调用 / 21 次失败）：
 * - 服务器名打错（`lldwb-nas-ip` vs `lldwb-nas`）时只给全量清单，模型只能重试；
 * - `ssh2` 缺失发生在 **profile 里的部署拷贝**（`…/profiles/desktop/plugins/dsh-ssh/node_modules/…`），
 *   而旧提示让人去源码目录装；
 * - 同一台 NAS 存了 `lldwb-nas` 与 `100.72.122.57:32422` 两份档案，行为不一致。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  duplicateHostProfiles,
  editDistance,
  explainSsh2Failure,
  suggestServerName,
  unknownServerMessage,
} from '../lib/diagnostics.mjs';

test('editDistance：基础距离', () => {
  assert.equal(editDistance('', ''), 0);
  assert.equal(editDistance('abc', 'abc'), 0);
  assert.equal(editDistance('abc', 'abd'), 1);
  assert.equal(editDistance('', 'abc'), 3);
  assert.equal(editDistance('kitten', 'sitting'), 3);
});

test('suggestServerName：`lldwb-nas-ip` → 建议 `lldwb-nas`', () => {
  const known = ['lldwb-nas', 'lldwb-pc-low', 'mac-mini', 'vps-150-241-207-60'];
  assert.equal(suggestServerName('lldwb-nas-ip', known), 'lldwb-nas');
  // 大小写不敏感
  assert.equal(suggestServerName('LLDWB-NAS', known), 'lldwb-nas');
});

test('suggestServerName：差太远就不硬猜', () => {
  const known = ['lldwb-nas', 'mac-mini'];
  assert.equal(suggestServerName('totally-different-host', known), '');
  assert.equal(suggestServerName('', known), '');
  assert.equal(suggestServerName('x', []), '');
});

test('unknownServerMessage：给近似名字 + 已保存清单', () => {
  const message = unknownServerMessage('lldwb-nas-ip', ['lldwb-nas', 'mac-mini']);
  assert.ok(message.includes('there is no server named'), message);
  assert.ok(message.includes('Did you mean "lldwb-nas"?'), message);
  assert.ok(message.includes('Known servers: lldwb-nas, mac-mini'), message);
});

test('unknownServerMessage：一台都没存时给"先建档"的指引', () => {
  const message = unknownServerMessage('anything', []);
  assert.ok(message.includes('ssh_host'), message);
  assert.ok(message.includes('add'), message);
});

test('explainSsh2Failure：部署拷贝 → 指向 junction/重装，而不是源码目录', () => {
  const result = explainSsh2Failure({
    error: new Error('ENOENT: no such file or directory, open \'…/.pnpm/ssh2@1.17.0/…/ssh2/lib/index.js\''),
    packageDir: 'C:/Users/me/.dsh/profiles/desktop/plugins/dsh-ssh',
    profilePluginsDir: 'C:/Users/me/.dsh/profiles',
  });
  assert.equal(result.kind, 'deployed');
  assert.ok(result.message.includes('deployed copy'), result.message);
  assert.ok(result.message.includes('junction'), result.message);
  assert.ok(result.message.includes('install_bundle'), result.message);
  assert.ok(result.message.includes('pnpm install --prod'), result.message);
});

test('explainSsh2Failure：源码目录 → 提示在该目录安装', () => {
  const result = explainSsh2Failure({
    error: new Error('Cannot find module ssh2'),
    packageDir: 'E:/dsh-plugins/dsh-ssh',
    profilePluginsDir: 'C:/Users/me/.dsh/profiles',
  });
  assert.equal(result.kind, 'source');
  assert.ok(result.message.includes('E:/dsh-plugins/dsh-ssh'), result.message);
});

test('duplicateHostProfiles：同 host:port 的多个档案归组', () => {
  const groups = duplicateHostProfiles([
    { name: 'lldwb-nas', host: '100.72.122.57', port: 32422 },
    { name: 'lldwb-nas-ip', host: '100.72.122.57', port: 32422 },
    { name: 'mac-mini', host: '192.168.1.4', port: 22 },
    { name: 'no-host', host: '', port: 22 },
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].names, ['lldwb-nas', 'lldwb-nas-ip']);
  assert.equal(groups[0].host, '100.72.122.57');
  assert.equal(groups[0].port, 32422);
});

test('duplicateHostProfiles：同一 host 不同端口不算重复', () => {
  const groups = duplicateHostProfiles([
    { name: 'a', host: 'h', port: 22 },
    { name: 'b', host: 'h', port: 2222 },
  ]);
  assert.deepEqual(groups, []);
});
