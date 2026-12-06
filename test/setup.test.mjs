/**
 * `lib/setup.mjs` 的纯逻辑测试。
 *
 * 这一层决定「写进 `~/.ssh/config`、`authorized_keys`、`known_hosts` 的文本对不对」，
 * 而这三处一旦写错，**症状是 ssh 整个不可用**（真实踩坑：BOM 让 ssh 报
 * `Bad configuration option`，排查时只看得到一串乱码字节）。所以逐条钉住：
 *
 * - 指纹/算法解析与 `ssh-keygen` 口径一致；
 * - `authorized_keys` 的追加/删除按 **base64** 比对（注释变了不等于换钥匙）；
 * - `known_hosts` 的 `[host]:port` 写法；
 * - `~/.ssh/config` 的 upsert **只动目标别名**，其它块原样保留；
 * - 生成的密钥是 OpenSSH 格式、公钥行可用、指纹可算。
 *
 * @module dsh-ssh/test/setup
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  addAuthorizedKey,
  addKnownHostsEntry,
  algorithmOfKeyBlob,
  defaultAlias,
  defaultKeyPath,
  formatKnownHostsLine,
  generateEd25519KeyPair,
  hasAuthorizedKey,
  keyFingerprint,
  parseAuthorizedKeys,
  removeAuthorizedKey,
  removeConfigBlock,
  removeKnownHostsEntry,
  renderConfigBlock,
  splitSshKeyLine,
  upsertConfigBlock,
} from '../lib/setup.mjs';

/** 一把固定的 ed25519 公钥（用于确定性断言）。 */
const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN/LATdbhipRjRIfoLyzj1P6gkVBogUszIIhMU7BNFjS gaw-verify-temp';
/** 同类型的另一把（只改 base64 末尾，模拟不同钥匙）。 */
const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN/LATdbhipRjRIfoLyzj1P6gkVBogUszIIhMU7BNFjT other@host';

test('splitSshKeyLine：拆出类型/密钥/注释，注释可省略', () => {
  assert.deepEqual(splitSshKeyLine(KEY_A), {
    type: 'ssh-ed25519',
    base64: 'AAAAC3NzaC1lZDI1NTE5AAAAIN/LATdbhipRjRIfoLyzj1P6gkVBogUszIIhMU7BNFjS',
    comment: 'gaw-verify-temp',
  });
  assert.equal(splitSshKeyLine('# comment'), undefined);
  assert.equal(splitSshKeyLine('   '), undefined);
  assert.equal(splitSshKeyLine('only-one-field'), undefined);
});

test('keyFingerprint：SHA256:… 且与手工计算一致', async () => {
  const { createHash } = await import('node:crypto');
  const parts = splitSshKeyLine(KEY_A);
  const expected = `SHA256:${createHash('sha256').update(Buffer.from(parts.base64, 'base64')).digest('base64').replace(/=+$/u, '')}`;
  assert.equal(keyFingerprint(KEY_A), expected);
  assert.ok(keyFingerprint(KEY_A).startsWith('SHA256:'));
  assert.equal(keyFingerprint('not a key'), '');
});

test('algorithmOfKeyBlob：从线格式 blob 读出算法名', () => {
  const algorithm = 'ssh-ed25519';
  const name = Buffer.from(algorithm, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(name.length, 0);
  const blob = Buffer.concat([length, name, Buffer.alloc(32, 1)]);
  assert.equal(algorithmOfKeyBlob(blob), 'ssh-ed25519');
  assert.equal(algorithmOfKeyBlob(Buffer.alloc(2)), '');
  assert.equal(algorithmOfKeyBlob(Buffer.from([0, 0, 0, 200, 1, 2])), '', '长度越界要判空，不能抛');
});

test('formatKnownHostsLine：22 端口用 host，非 22 端口用 [host]:port', () => {
  assert.equal(formatKnownHostsLine('example.com', 22, 'ssh-ed25519', 'AAAA'), 'example.com ssh-ed25519 AAAA');
  assert.equal(formatKnownHostsLine('example.com', 2222, 'ssh-ed25519', 'AAAA'), '[example.com]:2222 ssh-ed25519 AAAA');
});

test('known_hosts：追加幂等、换键时追加新行而不删旧行、可按 host:port 删除', () => {
  const entry = { host: '172.16.0.2', port: 32422, algorithm: 'ssh-ed25519', base64: 'AAAA' };
  const first = addKnownHostsEntry('', entry);
  assert.equal(first.changed, true);
  assert.ok(first.text.includes('[172.16.0.2]:32422 ssh-ed25519 AAAA'));

  const again = addKnownHostsEntry(first.text, entry);
  assert.equal(again.changed, false, '同一把键不能重复写');

  // 换过主机键（重装系统）：旧行保留 + 追加新行（与 OpenSSH 的行为一致）。
  const rotated = addKnownHostsEntry(first.text, { ...entry, base64: 'BBBB' });
  assert.equal(rotated.changed, true);
  assert.ok(rotated.text.includes('AAAA') && rotated.text.includes('BBBB'));

  const removed = removeKnownHostsEntry(rotated.text, '172.16.0.2', 32422);
  assert.equal(removed.removed, 2);
  assert.equal(removed.text, '');
});

test('authorized_keys：按 base64 判重（注释不同不算换钥匙）、可幂等追加与删除', () => {
  const added = addAuthorizedKey('', KEY_A);
  assert.equal(added.changed, true);
  assert.ok(added.text.endsWith('\n'));

  // 同一把钥匙换个注释：仍然算已存在。
  const sameKeyDifferentComment = KEY_A.replace('gaw-verify-temp', 'another@comment');
  assert.equal(hasAuthorizedKey(added.text, sameKeyDifferentComment), true);
  const again = addAuthorizedKey(added.text, sameKeyDifferentComment);
  assert.equal(again.changed, false);

  // 另一把钥匙：追加。
  const twoKeys = addAuthorizedKey(added.text, KEY_B);
  assert.equal(twoKeys.changed, true);
  assert.equal(parseAuthorizedKeys(twoKeys.text).length, 2);

  const removed = removeAuthorizedKey(twoKeys.text, KEY_A);
  assert.equal(removed.changed, true);
  assert.equal(parseAuthorizedKeys(removed.text).length, 1);
  assert.equal(hasAuthorizedKey(removed.text, KEY_A), false);

  // 再删一次：不报变化。
  assert.equal(removeAuthorizedKey(removed.text, KEY_A).changed, false);
});

test('parseAuthorizedKeys：跳过注释与空行，逐把算指纹', () => {
  const text = [
    '# managed by hand',
    '',
    KEY_A,
    KEY_B,
    '   ',
  ].join('\n');
  const keys = parseAuthorizedKeys(text);
  assert.equal(keys.length, 2);
  assert.equal(keys[0].comment, 'gaw-verify-temp');
  assert.ok(keys[0].fingerprint.startsWith('SHA256:'));
  assert.notEqual(keys[0].fingerprint, keys[1].fingerprint);
});

test('renderConfigBlock：22 端口省略 Port，别名与身份文件都写进去', () => {
  const block = renderConfigBlock({
    alias: 'nas',
    host: '172.16.0.2',
    port: 22,
    user: 'lldwb',
    identityFile: 'C:/Users/me/.ssh/dsh_nas_ed25519',
  });
  assert.ok(block.startsWith('Host nas\n'));
  assert.ok(block.includes('    HostName 172.16.0.2\n'));
  assert.equal(block.includes('    Port 22'), false, '22 端口不必写 Port');
  assert.ok(block.includes('    User lldwb\n'));
  assert.ok(block.includes('    IdentityFile C:/Users/me/.ssh/dsh_nas_ed25519\n'));
  assert.ok(block.includes('    IdentitiesOnly yes\n'));
  assert.ok(block.endsWith('    StrictHostKeyChecking accept-new'), '块内最后一行不带尾随换行');

  const withPort = renderConfigBlock({ alias: 'nas', host: 'h', port: 32422, user: 'u', identityFile: '' });
  assert.ok(withPort.includes('    Port 32422\n'));
  assert.equal(withPort.includes('IdentityFile'), false, '没有密钥时不写 IdentityFile');
});

test('ssh config：upsert 只替换目标别名块，其它 Host 原样保留', () => {
  const existing = [
    'Host github.com',
    '    User git',
    '',
    'Host nas',
    '    HostName 10.0.0.1',
    '    User old',
    '',
    'Host other',
    '    User x',
    '',
  ].join('\n');

  const block = renderConfigBlock({ alias: 'nas', host: '172.16.0.2', port: 32422, user: 'lldwb', identityFile: '/k' });
  const updated = upsertConfigBlock(existing, 'nas', block);
  assert.equal(updated.changed, true);
  assert.ok(updated.text.includes('Host github.com'), '其它块必须保留');
  assert.ok(updated.text.includes('Host other'), '其它块必须保留');
  assert.ok(updated.text.includes('HostName 172.16.0.2'));
  assert.equal(updated.text.includes('User old'), false, '旧块内容必须被替换掉');
  // 只应有一个 nas 块。
  assert.equal((updated.text.match(/^Host nas$/gmu) ?? []).length, 1);

  // 幂等：再 upsert 同一块不变化。
  assert.equal(upsertConfigBlock(updated.text, 'nas', block).changed, false);
});

test('ssh config：upsert 到空文本、remove 还原', () => {
  const block = renderConfigBlock({ alias: 'nas', host: 'h', port: 22, user: 'u', identityFile: '/k' });
  const created = upsertConfigBlock('', 'nas', block);
  assert.equal(created.changed, true);
  assert.ok(created.text.startsWith('Host nas\n'));

  const removed = removeConfigBlock(created.text, 'nas');
  assert.equal(removed.removed, true);
  assert.equal(removed.text, '');
  assert.equal(removeConfigBlock(created.text, 'nope').removed, false);
});

test('ssh config：Host 行有多个别名时也能匹配', () => {
  const existing = ['Host a b nas', '    User u', ''].join('\n');
  const block = renderConfigBlock({ alias: 'nas', host: 'h', port: 22, user: 'u', identityFile: '' });
  const updated = upsertConfigBlock(existing, 'nas', block);
  assert.ok(updated.text.startsWith('Host nas\n'), '命中的多别名 Host 行应被整体替换');
  assert.equal(updated.text.includes('Host a b nas'), false);
});

test('generateEd25519KeyPair：OpenSSH 私钥 + 可用公钥行 + 可算指纹', async () => {
  const pair = await generateEd25519KeyPair({ comment: 'dsh-ssh:nas' });
  assert.ok(pair.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----'), '必须是 OpenSSH 私钥格式');
  assert.ok(pair.privateKey.trimEnd().endsWith('-----END OPENSSH PRIVATE KEY-----'));
  const parts = splitSshKeyLine(pair.publicKey);
  assert.equal(parts.type, 'ssh-ed25519');
  assert.equal(parts.comment, 'dsh-ssh:nas', '注释应替换成调用方给的');
  assert.ok(pair.fingerprint.startsWith('SHA256:'));
  // 公钥能被 authorized_keys 解析器接受
  assert.equal(hasAuthorizedKey('', pair.publicKey), false);
  assert.equal(hasAuthorizedKey(addAuthorizedKey('', pair.publicKey).text, pair.publicKey), true);
});

test('defaultKeyPath / defaultAlias：路径可预测，非法字符被替换', () => {
  const keyPath = defaultKeyPath('nas', 'C:\\Users\\me');
  assert.ok(keyPath.includes('.ssh'), keyPath);
  assert.ok(keyPath.includes('dsh_nas_ed25519'), keyPath);

  // 名字里的斜杠必须是**文件名内**的非法字符，不能变成目录分隔符。
  const weird = defaultKeyPath('a/b c', '/home/me');
  const baseName = weird.split(/[\\/]/u).pop() ?? '';
  assert.equal(baseName, 'dsh_a_b_c_ed25519', `实际文件名：${baseName}`);
  assert.equal(defaultAlias('nas'), 'nas');
  assert.equal(defaultAlias('my host'), 'my-host');
});
