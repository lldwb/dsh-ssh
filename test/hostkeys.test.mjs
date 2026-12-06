/**
 * `lib/hostkeys.mjs` 的测试 —— 插件自己连接时的主机键校验。
 *
 * 这一层的错误后果是**安全**而不是「功能不好用」：判错一次就等于让中间人接管连接。
 * 所以除了正常路径，重点钉住三件事：
 *
 * 1. `known_hosts` 的三种写法都要认（明文 / `[host]:port` / OpenSSH 哈希 `|1|salt|hmac`）；
 * 2. 键不一致必须**拒绝**，且拒绝信息里要能看出「服务器出示了什么、记录里是什么」；
 * 3. `accept-new` 只对「未知主机」放行，对「已知主机换了键」绝不放行。
 *
 * @module dsh-ssh/test/hostkeys
 */

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';

import {
  HOST_KEY_POLICIES,
  addKnownHostsEntry,
  algorithmOfKeyBlob,
  findKnownHostsEntries,
  fingerprintOfBase64,
  formatKnownHostsLine,
  knownHostsDestination,
  parseKnownHostsLine,
  patternMatches,
  removeKnownHostsEntry,
  verdictForHostKey,
} from '../lib/hostkeys.mjs';

/** 一把固定的 ed25519 主机键（base64 部分用于比对，不要求是真实密钥）。 */
const KEY_A = 'AAAAC3NzaC1lZDI1NTE5AAAAIN/LATdbhipRjRIfoLyzj1P6gkVBogUszIIhMU7BNFjS';
const KEY_B = 'AAAAC3NzaC1lZDI1NTE5AAAAIEh86BROCU+Gdf89bn6Q55UTx7TaPIKhavFaJkKK8YFb';

/** 生成 OpenSSH 哈希写法 `|1|salt|hmac`。 */
function hashedPattern(host, port) {
  const salt = Buffer.from('0123456789abcdef', 'hex');
  const destination = knownHostsDestination(host, port);
  const hmac = createHmac('sha1', salt).update(destination).digest();
  return `|1|${salt.toString('base64')}|${hmac.toString('base64')}`;
}

test('knownHostsDestination：22 端口用裸主机名，其它端口用 [host]:port', () => {
  assert.equal(knownHostsDestination('example.com', 22), 'example.com');
  assert.equal(knownHostsDestination('example.com', 32422), '[example.com]:32422');
  assert.equal(knownHostsDestination('example.com'), 'example.com', '省略端口按 22 处理');
});

test('parseKnownHostsLine：认明文/多目标/哈希，跳过注释与坏行', () => {
  assert.deepEqual(parseKnownHostsLine('nas ssh-ed25519 AAAA'), {
    patterns: ['nas'],
    algorithm: 'ssh-ed25519',
    base64: 'AAAA',
  });
  assert.deepEqual(parseKnownHostsLine('[172.16.0.2]:32422 ssh-ed25519 AAAA').patterns, ['[172.16.0.2]:32422']);
  assert.deepEqual(parseKnownHostsLine('a.example,b.example ssh-rsa BBBB').patterns, ['a.example', 'b.example']);
  assert.equal(parseKnownHostsLine('|1|c2FsdA==|aGFzaA== ssh-ed25519 AAAA').patterns.length, 1);
  assert.equal(parseKnownHostsLine('# comment'), undefined);
  assert.equal(parseKnownHostsLine(''), undefined);
  assert.equal(parseKnownHostsLine('too-few'), undefined);
});

test('patternMatches：明文区分端口写法、大小写不敏感', () => {
  assert.equal(patternMatches('nas', 'nas', 22), true);
  assert.equal(patternMatches('NAS', 'nas', 22), true, '主机名大小写不敏感');
  assert.equal(patternMatches('nas', 'nas', 32422), false, '非 22 端口必须用 [host]:port 写法');
  assert.equal(patternMatches('[nas]:32422', 'nas', 32422), true);
  assert.equal(patternMatches('[nas]:32422', 'nas', 22), false);
});

test('patternMatches：OpenSSH 哈希写法（|1|salt|hmac）', () => {
  const pattern = hashedPattern('172.16.0.2', 32422);
  assert.equal(patternMatches(pattern, '172.16.0.2', 32422), true);
  assert.equal(patternMatches(pattern, '172.16.0.2', 22), false, '端口变了哈希就不匹配');
  assert.equal(patternMatches(pattern, 'other.host', 32422), false);
  // 篡改一个字符必须不匹配（不能因为格式像就放行）。
  const tampered = `${pattern.slice(0, -2)}${pattern.endsWith('==') ? 'A=' : 'AA'}`;
  assert.equal(patternMatches(tampered, '172.16.0.2', 32422), false);
});

test('findKnownHostsEntries：能同时命中明文与哈希条目', () => {
  const text = [
    'other.example ssh-ed25519 CCCC',
    `${hashedPattern('nas', 22)} ssh-ed25519 ${KEY_A}`,
    'nas ssh-rsa DDDD',
  ].join('\n');
  const entries = findKnownHostsEntries(text, 'nas', 22);
  assert.equal(entries.length, 2, '两条都要命中（一台机器常有多把不同算法的主机键）');
  assert.deepEqual(entries.map((entry) => entry.base64), [KEY_A, 'DDDD']);
});

test('verdictForHostKey：匹配 → accept；已知主机换键 → reject 且信息可读', () => {
  const text = formatKnownHostsLine('nas', 22, 'ssh-ed25519', KEY_A).concat('\n');

  const ok = verdictForHostKey({ text, host: 'nas', port: 22, algorithm: 'ssh-ed25519', base64: KEY_A, policy: 'accept-new' });
  assert.equal(ok.action, 'accept');

  const mismatch = verdictForHostKey({ text, host: 'nas', port: 22, algorithm: 'ssh-ed25519', base64: KEY_B, policy: 'accept-new' });
  assert.equal(mismatch.action, 'reject', 'accept-new 绝不能对「已记录但换了键」放行');
  assert.ok(mismatch.reason.includes('不符'), mismatch.reason);
  assert.ok(mismatch.reason.includes(fingerprintOfBase64(KEY_A)), '拒绝信息要给出记录里的指纹');
  assert.ok(mismatch.reason.includes(fingerprintOfBase64(KEY_B)), '拒绝信息要给出服务器出示的指纹');
  assert.ok(mismatch.reason.includes('中间人'), '要说明风险');
});

test('verdictForHostKey：未知主机按策略分流（accept-new 写入 / strict 拒绝）', () => {
  const fresh = verdictForHostKey({ text: '', host: 'nas', port: 32422, algorithm: 'ssh-ed25519', base64: KEY_A, policy: 'accept-new' });
  assert.equal(fresh.action, 'add');
  assert.equal(typeof fresh.text, 'string');
  assert.ok(fresh.text.includes(`[nas]:32422 ssh-ed25519 ${KEY_A}`), '写入的应是 [host]:port 形式');

  const strict = verdictForHostKey({ text: '', host: 'nas', port: 32422, algorithm: 'ssh-ed25519', base64: KEY_A, policy: 'strict' });
  assert.equal(strict.action, 'reject');
  assert.ok(strict.reason.includes('未受信任'), strict.reason);

  const off = verdictForHostKey({ text: '', host: 'nas', port: 22, algorithm: 'ssh-ed25519', base64: KEY_A, policy: 'off' });
  assert.equal(off.action, 'accept', 'off 保持旧行为');
  assert.equal(HOST_KEY_POLICIES.length, 3);
});

test('addKnownHostsEntry：幂等、换键追加不删旧行、哈希条目下的判重', () => {
  const entry = { host: 'nas', port: 32422, algorithm: 'ssh-ed25519', base64: KEY_A };
  const first = addKnownHostsEntry('', entry);
  assert.equal(first.changed, true);
  assert.equal(addKnownHostsEntry(first.text, entry).changed, false, '同一把键不能重复写');

  // 已有一条**哈希写法**的同一把键：也要认出来，不能重复追加。
  const hashedText = `${hashedPattern('nas', 32422)} ssh-ed25519 ${KEY_A}\n`;
  assert.equal(addKnownHostsEntry(hashedText, entry).changed, false, '哈希条目也要能判重');

  const rotated = addKnownHostsEntry(first.text, { ...entry, base64: KEY_B });
  assert.equal(rotated.changed, true);
  assert.ok(rotated.text.includes(KEY_A) && rotated.text.includes(KEY_B), '换键时旧行保留 + 追加新行');
});

test('removeKnownHostsEntry：明文与哈希条目都能删，且不误删别的机器', () => {
  const text = [
    'other.example ssh-ed25519 CCCC',
    `nas ssh-ed25519 ${KEY_A}`,
    `${hashedPattern('nas', 32422)} ssh-ed25519 ${KEY_B}`,
    '',
  ].join('\n');
  const removed = removeKnownHostsEntry(text, 'nas', 22);
  assert.equal(removed.removed, 1);
  assert.ok(removed.text.includes('other.example'));
  assert.ok(removed.text.includes(KEY_B), '另一个端口的条目不能删');

  const removedHashed = removeKnownHostsEntry(text, 'nas', 32422);
  assert.equal(removedHashed.removed, 1, '哈希写法也要能按主机删掉');
  assert.ok(removedHashed.text.includes(KEY_A));
});

test('algorithmOfKeyBlob：从线格式 blob 读出算法名', () => {
  const name = Buffer.from('ssh-ed25519', 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(name.length, 0);
  assert.equal(algorithmOfKeyBlob(Buffer.concat([length, name, Buffer.alloc(32, 1)])), 'ssh-ed25519');
  assert.equal(algorithmOfKeyBlob(Buffer.alloc(2)), '');
  assert.equal(algorithmOfKeyBlob(Buffer.from([0, 0, 0, 200, 1])), '');
});

test('fingerprintOfBase64：SHA256: 形式，且与 ssh-keygen -lf 逐字一致', () => {
  // 交叉校验（2026-12-06 实测）：
  //   ssh-keygen -lf tmp.pub
  //   → 256 SHA256:aDTU1uOae1uDjcDfi8L0RD9x6sQatq/fKKObc7peFQY test@x (ED25519)
  assert.equal(
    fingerprintOfBase64(KEY_A),
    'SHA256:aDTU1uOae1uDjcDfi8L0RD9x6sQatq/fKKObc7peFQY',
    '与 ssh-keygen -lf 的输出必须逐字相同，否则拒绝信息里的指纹用户对不上',
  );
  assert.equal(fingerprintOfBase64(''), '');
  assert.equal(fingerprintOfBase64('not base64!!'), '');
});
