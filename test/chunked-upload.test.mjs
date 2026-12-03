/**
 * Chunked, resumable uploads.
 *
 * A single SFTP stream is all-or-nothing: the 2.39 GB upload in session `6ea5019d`
 * died at 83 % and had to restart from zero. `ssh_upload` now splits a file above
 * `chunkSizeMB` into parts, assembles them on the remote, verifies the size, and
 * keeps the parts when anything fails so the same call resumes.
 *
 * These tests drive the real tool against an in-memory SFTP server plus a fake
 * remote shell, so part naming, the assembly command, the size checks and the
 * resume path are all exercised without a socket.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { fakeSftp, fakeStream, tempDir, toolsFor } from './fake-ssh.mjs';

const MEBIBYTE = 1024 * 1024;

/**
 * A byte pattern where every position is distinguishable, so a wrong part order
 * fails the content comparison instead of passing by coincidence.
 *
 * @param {number} size - byte count.
 * @returns {Buffer} the buffer.
 */
function patternedBytes(size) {
  const buffer = Buffer.allocUnsafe(size);
  for (let index = 0; index < size; index += 1) buffer[index] = index % 251;
  return buffer;
}

/**
 * Turn a Windows-spelled logical path into the SFTP spelling the plugin uses
 * (`C:\work\a` → `/C:/work/a`).
 *
 * @param {string} value - a logical path.
 * @returns {string} the SFTP path.
 */
function toSftpSpelling(value) {
  if (!/^[A-Za-z]:/.test(value)) return value;
  return `/${value[0]}:${value.slice(2).replace(/\\/g, '/')}`;
}

/**
 * Decode the PowerShell wrapper produced by `execCommand` for a Windows remote.
 *
 * The wrapper embeds the user script inside a PowerShell single-quoted string, so
 * the script comes back with its own single quotes doubled; undo that layer.
 *
 * @param {string} command - the wire command.
 * @returns {string} the decoded script (empty when it is not wrapped).
 */
function decodeWindows(command) {
  const marker = '-EncodedCommand ';
  const at = command.indexOf(marker);
  if (at < 0) return '';
  const wrapper = Buffer.from(command.slice(at + marker.length).trim(), 'base64').toString('utf16le');
  const embedded = /\$dshCommand = '((?:[^']|'')*)'/.exec(wrapper);
  return embedded === null ? wrapper : embedded[1].replace(/''/g, "'");
}

/**
 * A fake remote shell: interprets the assembly and removal commands the plugin
 * generates, against the same in-memory SFTP entries.
 *
 * @param {Map<string, any>} entries - the fake SFTP entries.
 * @param {string} platform - `posix` or `windows`.
 * @param {number} exitCode - what the fake remote shell exits with.
 * @returns {(command: string) => void} the interpreter.
 */
function shellSimulator(entries, platform, exitCode) {
  /** @param {string[]} parts - SFTP-spelled part paths. @param {string} target - SFTP-spelled target. */
  const assemble = (parts, target) => {
    const content = Buffer.concat(parts.map((part) => {
      const entry = entries.get(part);
      assert.ok(entry !== undefined, `assembly referenced a missing part: ${part}`);
      return entry.content;
    }));
    entries.set(target, { kind: 'file', content });
  };
  /** @param {string[]} parts - SFTP-spelled part paths. */
  const remove = (parts) => {
    for (const part of parts) entries.delete(part);
  };
  /** @param {string} value - a PowerShell single-quoted literal body. @returns {string} unescaped. */
  const unquotePs = (value) => value.replace(/''/g, "'");

  return (command) => {
    // A failing shell must not mutate the fake remote: the plugin is expected to
    // keep the parts and report the failure.
    if (exitCode !== 0) return;
    if (platform === 'windows') {
      const script = decodeWindows(command);
      const loops = /1\.\.(\d+)\|/.exec(script);
      if (script.includes('[System.IO.File]::Create')) {
        const target = unquotePs(/Create\('((?:[^']|'')*)'\)/.exec(script)[1]);
        const base = unquotePs(/\$p='((?:[^']|'')*)'/.exec(script)[1]);
        const count = Number(loops?.[1] ?? 0);
        const parts = Array.from({ length: count }, (_, index) => toSftpSpelling(`${base}${String(index + 1).padStart(4, '0')}`));
        assemble(parts, toSftpSpelling(target));
        return;
      }
      if (script.includes('Remove-Item')) {
        const base = unquotePs(/LiteralPath \('((?:[^']|'')*)'\+/.exec(script)[1]);
        const count = Number(loops?.[1] ?? 0);
        remove(Array.from({ length: count }, (_, index) => toSftpSpelling(`${base}${String(index + 1).padStart(4, '0')}`)));
      }
      return;
    }
    /** @type {string[]} */
    const quoted = [...command.matchAll(/'((?:[^']|'\\'')*)'/g)].map((match) => match[1].replace(/'\\''/g, "'"));
    if (command.startsWith('cat -- ')) {
      assemble(quoted.slice(0, -1), quoted[quoted.length - 1]);
      return;
    }
    if (command.startsWith('rm -f -- ')) remove(quoted);
  };
}

/**
 * Build one fake client plus the recorded activity.
 *
 * @param {{ platform?: 'posix' | 'windows', exitCode?: number }} [options] - overrides.
 * @returns {{ client: any, entries: Map<string, any>, commands: string[], puts: string[] }} the harness.
 */
function makeHarness(options = {}) {
  const platform = options.platform ?? 'posix';
  const entries = new Map();
  const commands = [];
  const puts = [];
  const sftp = fakeSftp(entries);
  const baseFastPut = sftp.fastPut.bind(sftp);
  sftp.fastPut = (localPath, remotePath, callback) => {
    puts.push(remotePath);
    baseFastPut(localPath, remotePath, callback);
  };
  const simulate = shellSimulator(entries, platform, options.exitCode ?? 0);
  const client = new EventEmitter();
  client.__dshSshHome = platform === 'windows' ? 'C:\\Users\\me' : '/root';
  client.__dshSshPlatform = platform === 'windows'
    ? { kind: 'windows', family: 'Windows' }
    : { kind: 'posix', family: 'Linux' };
  client.sftp = (callback) => callback(null, sftp);
  client.exec = (command, callback) => {
    commands.push(command);
    simulate(command);
    callback(null, fakeStream({ stdout: '', stderr: '', code: options.exitCode ?? 0 }));
  };
  client.end = () => {};
  return { client, entries, commands, puts };
}

/**
 * Wire the harness into a fresh set of tools.
 *
 * @param {{ platform?: 'posix' | 'windows', exitCode?: number }} [options] - harness overrides.
 * @returns {{ harness: ReturnType<typeof makeHarness>, tools: Map<string, any> }} the tools and harness.
 */
function toolsWithHarness(options = {}) {
  const harness = makeHarness(options);
  const { byName, fake } = toolsFor();
  fake.service.clientFor = async () => harness.client;
  return { harness, tools: byName };
}

/**
 * Write a file of the given size into a temp dir.
 *
 * @param {import('node:test').TestContext} t - the test, for cleanup.
 * @param {string} name - file name.
 * @param {number} size - byte count.
 * @returns {{ localPath: string, bytes: Buffer }} the file.
 */
function localFile(t, name, size) {
  const dir = tempDir(t);
  const localPath = path.join(dir, name);
  const bytes = patternedBytes(size);
  fs.writeFileSync(localPath, bytes);
  return { localPath, bytes };
}

const PART = '.dsh-ssh-part-';

test('a file above the part size uploads as parts, assembles, verifies and cleans up', async (t) => {
  const { harness, tools } = toolsWithHarness();
  const { localPath, bytes } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);

  const value = await tools.get('ssh_upload').execute({ localPath, remotePath: '/root/pkg.tar', chunkSizeMB: 1 });

  assert.equal(value.ok, true, value.summary);
  assert.equal(value.bytes, bytes.length);
  assert.deepEqual(harness.puts, [
    `/root/pkg.tar${PART}0001`,
    `/root/pkg.tar${PART}0002`,
    `/root/pkg.tar${PART}0003`,
  ]);
  assert.equal(harness.commands.length, 2, 'one assemble command and one cleanup command');
  assert.match(harness.commands[0], /^cat -- /);
  assert.match(harness.commands[1], /^rm -f -- /);
  const final = harness.entries.get('/root/pkg.tar');
  assert.equal(Buffer.compare(final.content, bytes), 0, 'assembled bytes must match the source exactly');
  assert.equal([...harness.entries.keys()].filter((key) => key.includes(PART)).length, 0, 'parts must be removed');
  assert.match(value.summary, /分片：3 片/);
});

test('re-running a completed chunked upload is a no-op', async (t) => {
  const { harness, tools } = toolsWithHarness();
  const { localPath } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);
  const args = { localPath, remotePath: '/root/pkg.tar', chunkSizeMB: 1 };
  assert.equal((await tools.get('ssh_upload').execute(args)).ok, true);
  const putsBefore = harness.puts.length;
  const commandsBefore = harness.commands.length;

  const again = await tools.get('ssh_upload').execute(args);

  assert.equal(again.ok, true);
  assert.equal(harness.puts.length, putsBefore, 'no part may be re-sent');
  assert.equal(harness.commands.length, commandsBefore, 'no assembly may run again');
  assert.match(again.summary, /目标已完整/);
});

test('a partial transfer resumes: existing parts with the right size are skipped', async (t) => {
  const { harness, tools } = toolsWithHarness();
  const { localPath, bytes } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);
  // Simulate an interrupted run: part 1 already landed, the target does not exist.
  harness.entries.set(`/root/pkg.tar${PART}0001`, { kind: 'file', content: bytes.subarray(0, MEBIBYTE) });

  const value = await tools.get('ssh_upload').execute({ localPath, remotePath: '/root/pkg.tar', chunkSizeMB: 1 });

  assert.equal(value.ok, true, value.summary);
  assert.deepEqual(harness.puts, [`/root/pkg.tar${PART}0002`, `/root/pkg.tar${PART}0003`]);
  assert.match(value.summary, /复用 1 片/);
  const final = harness.entries.get('/root/pkg.tar');
  assert.equal(Buffer.compare(final.content, bytes), 0);
});

test('a failed assembly keeps the parts and reports how to resume', async (t) => {
  const { harness, tools } = toolsWithHarness({ exitCode: 1 });
  const { localPath } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);

  const value = await tools.get('ssh_upload').execute({ localPath, remotePath: '/root/pkg.tar', chunkSizeMB: 1 });

  assert.equal(value.ok, false);
  assert.match(value.summary, /拼接分片失败/);
  assert.match(value.summary, /断点续传/);
  assert.equal(harness.entries.has('/root/pkg.tar'), false);
  assert.equal([...harness.entries.keys()].filter((key) => key.includes(PART)).length, 3, 'parts must be retained');
});

test('chunkSizeMB 0 keeps the single-stream path', async (t) => {
  const { harness, tools } = toolsWithHarness();
  const { localPath } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);

  const value = await tools.get('ssh_upload').execute({ localPath, remotePath: '/root/pkg.tar', chunkSizeMB: 0 });

  assert.equal(value.ok, true, value.summary);
  assert.deepEqual(harness.puts, ['/root/pkg.tar']);
  assert.equal(harness.commands.length, 0);
  assert.doesNotMatch(value.summary, /分片/);
});

test('a file below the default 256 MB part size stays single-stream', async (t) => {
  const { harness, tools } = toolsWithHarness();
  const { localPath } = localFile(t, 'pkg.tar', 2 * MEBIBYTE);

  const value = await tools.get('ssh_upload').execute({ localPath, remotePath: '/root/pkg.tar' });

  assert.equal(value.ok, true, value.summary);
  assert.deepEqual(harness.puts, ['/root/pkg.tar']);
  assert.equal(harness.commands.length, 0);
});

test('a Windows remote assembles with PowerShell instead of cat', async (t) => {
  const { harness, tools } = toolsWithHarness({ platform: 'windows' });
  const { localPath, bytes } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);

  const value = await tools.get('ssh_upload').execute({ localPath, remotePath: 'C:\\work\\pkg.tar', chunkSizeMB: 1 });

  assert.equal(value.ok, true, value.summary);
  assert.equal(harness.puts.length, 3);
  const assembleScript = decodeWindows(harness.commands[0]);
  const removeScript = decodeWindows(harness.commands[1]);
  assert.match(assembleScript, /\[System\.IO\.File\]::Create\('C:\\work\\pkg\.tar'\)/);
  assert.match(assembleScript, /CopyTo/);
  assert.match(removeScript, /Remove-Item/);
  const final = harness.entries.get('/C:/work/pkg.tar');
  assert.equal(Buffer.compare(final.content, bytes), 0);
  assert.equal([...harness.entries.keys()].filter((key) => key.includes(PART)).length, 0);
});

test('a chunked upload settles when the caller aborts before the first part', async (t) => {
  const { harness, tools } = toolsWithHarness();
  const { localPath } = localFile(t, 'pkg.tar', 2.5 * MEBIBYTE);
  const controller = new AbortController();
  controller.abort();

  const value = await tools.get('ssh_upload').execute(
    { localPath, remotePath: '/root/pkg.tar', chunkSizeMB: 1 },
    { signal: controller.signal },
  );

  assert.equal(value.ok, false);
  assert.match(value.summary, /取消/);
  assert.equal(harness.puts.length, 0);
});
