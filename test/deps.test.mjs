/**
 * 依赖流程（`lib/deps.mjs`）的纯函数测试。
 *
 * 现场依据（2026-12-01）：云主机直连 PyPI 501 KB/s，本机走系统代理 903 KB/s、上传 4.75 MB/s，
 * 所以默认「本机下载 → 上传 → 离线安装」；本机太慢才回退服务器直连。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_PACKAGES,
  buildLocalPipDownloadArgs,
  buildRemoteOfflineInstallArgs,
  classifyPipInstall,
  describeInstallFailure,
  parsePackages,
  parsePythonVersion,
  splitByPresence,
  totalBytes,
  wheelPlatformTags,
} from '../lib/deps.mjs';

test('parsePackages：逗号/空格分隔、去重、拒绝版本约束与 URL', () => {
  assert.deepEqual(parsePackages('numpy, torch  pillow'), ['numpy', 'torch', 'pillow']);
  assert.deepEqual(parsePackages(['numpy', 'NumPy', 'torch']), ['numpy', 'torch'], '大小写去重');
  assert.throws(() => parsePackages('torch==2.5.1'), /不合法/u, '不允许版本约束');
  assert.throws(() => parsePackages('https://example.com/x.whl'), /不合法/u, '不允许 URL');
  const many = Array.from({ length: MAX_PACKAGES + 1 }, (_, index) => `pkg${index}`);
  assert.throws(() => parsePackages(many), /最多/u);
});

test('parsePythonVersion：取主次版本号', () => {
  assert.deepEqual(parsePythonVersion('Python 3.11.9'), { major: 3, minor: 11 });
  assert.deepEqual(parsePythonVersion('Python 3.13.0rc1\n'), { major: 3, minor: 13 });
  assert.equal(parsePythonVersion('bash: python3: command not found'), null);
  assert.equal(parsePythonVersion(''), null);
});

test('wheelPlatformTags：Linux 给 manylinux、macOS 给 macosx，未知平台返回空（由调用方回退直连）', () => {
  assert.ok(wheelPlatformTags({ os: 'linux', arch: 'x86_64' }).includes('manylinux2014_x86_64'));
  assert.ok(wheelPlatformTags({ os: 'linux', arch: 'aarch64' }).includes('manylinux2014_aarch64'));
  // 2026-12-01 实测修正：mac-mini 是 macOS arm64，只处理 Linux 会下成 Windows wheel。
  assert.ok(wheelPlatformTags({ os: 'darwin', arch: 'arm64' }).includes('macosx_11_0_arm64'));
  assert.ok(wheelPlatformTags({ os: 'darwin', arch: 'x86_64' }).includes('macosx_10_9_x86_64'));
  assert.deepEqual(wheelPlatformTags({ os: 'linux', arch: 'riscv64' }), [], '未知架构不猜');
  assert.deepEqual(wheelPlatformTags({ os: 'windows', arch: 'x86_64' }), [], 'Windows 远端不走这条流程');
  // 标签顺序：把兼容面最大的放前面（pip 一次只接受一个 --platform）。
  assert.equal(wheelPlatformTags({ os: 'linux', arch: 'x86_64' })[0], 'manylinux2014_x86_64');
});

test('buildLocalPipDownloadArgs：跨平台下载带 --platform/--python-version/--abi', () => {
  const args = buildLocalPipDownloadArgs({
    packages: ['numpy'],
    destDir: '/tmp/wheels',
    python: { major: 3, minor: 11 },
    platformTags: ['manylinux2014_x86_64'],
  });
  assert.deepEqual(args.slice(0, 3), ['download', '--dest', '/tmp/wheels']);
  assert.ok(args.includes('--only-binary'));
  assert.ok(args.includes('manylinux2014_x86_64'));
  assert.ok(args.includes('3.11'));
  assert.ok(args.includes('cp311'));
  assert.equal(args[args.length - 1], 'numpy');
});

test('buildLocalPipDownloadArgs：同平台（无标签）时不加 --platform', () => {
  const args = buildLocalPipDownloadArgs({ packages: ['numpy'], destDir: '/tmp/w', python: { major: 3, minor: 11 }, platformTags: [] });
  assert.ok(!args.includes('--platform'));
});

test('buildRemoteOfflineInstallArgs：必须是 --no-index + --find-links（不联网）', () => {
  const args = buildRemoteOfflineInstallArgs({ packages: ['numpy', 'torch'], wheelDir: '/root/.dsh-ssh/wheels' });
  assert.ok(args.includes('--no-index'), '离线安装不能联网');
  assert.ok(args.includes('--find-links'));
  assert.ok(args.includes('/root/.dsh-ssh/wheels'));
  assert.deepEqual(args.slice(-2), ['numpy', 'torch']);
});

test('classifyPipInstall：成功/已满足/平台不匹配/无 pip/权限/磁盘满', () => {
  assert.deepEqual(classifyPipInstall({ exitCode: 0, stdout: 'Successfully installed numpy-2.0', stderr: '' }), { ok: true, reason: 'installed' });
  assert.deepEqual(classifyPipInstall({ exitCode: 0, stdout: 'Requirement already satisfied: numpy', stderr: '' }), { ok: true, reason: 'already-satisfied' });
  assert.equal(classifyPipInstall({ exitCode: 1, stdout: '', stderr: 'Could not find a version that satisfies the requirement x' }).reason, 'wheel-mismatch');
  assert.equal(classifyPipInstall({ exitCode: 1, stdout: '', stderr: 'No module named pip' }).reason, 'no-pip');
  assert.equal(classifyPipInstall({ exitCode: 1, stdout: '', stderr: 'Permission denied: /usr/lib' }).reason, 'permission');
  assert.equal(classifyPipInstall({ exitCode: 1, stdout: '', stderr: 'No space left on device' }).reason, 'disk-full');
  assert.equal(classifyPipInstall({ exitCode: 2, stdout: 'boom', stderr: '' }).reason, 'unknown');
});

test('describeInstallFailure：每种原因都有下一步动作，且都劝"不要盲目重试"', () => {
  for (const reason of ['wheel-mismatch', 'no-pip', 'permission', 'disk-full', 'unknown']) {
    const text = describeInstallFailure(reason);
    assert.ok(text.length > 10, reason);
  }
  assert.ok(describeInstallFailure('wheel-mismatch').includes('python3 -V'));
  assert.ok(describeInstallFailure('no-pip').includes('ensurepip'));
  assert.ok(describeInstallFailure('unknown').includes('不要盲目重试'));
});

test('splitByPresence：区分已有与缺失（大小写不敏感）', () => {
  const result = splitByPresence({ packages: ['numpy', 'torch', 'pillow'], present: ['NumPy'] });
  assert.deepEqual(result.present, ['numpy']);
  assert.deepEqual(result.missing, ['torch', 'pillow']);
});

test('totalBytes：只累加有效正数', () => {
  assert.equal(totalBytes([{ size: 10 }, { size: 20 }]), 30);
  assert.equal(totalBytes([{ size: -5 }, { size: Number.NaN }, {}]), 0);
  assert.equal(totalBytes([]), 0);
});
