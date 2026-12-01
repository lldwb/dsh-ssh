/**
 * `ssh_deps`：远程 Python 依赖「先查 → 本机下载（走系统代理）→ 上传 → 离线安装」。
 *
 * 为什么单独一个文件：`lib/tools.mjs` 已经 1100 行，依赖流程的编排（探测、检查、下载、
 * 上传、离线装、验证）自成一块，放进来会淹没那六个工具的主体。
 *
 * @module dsh-ssh/lib/tools-deps
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

import {
  MAX_PACKAGES,
  buildLocalPipDownloadArgs,
  buildRemoteOfflineInstallArgs,
  classifyPipInstall,
  describeInstallFailure,
  isLocalDownloadTooSlow,
  localPythonCandidates,
  parsePackages,
  parsePythonVersion,
  splitByPresence,
  totalBytes,
  wheelPlatformTags,
} from './deps.mjs';
import { humanBytes, resolveSystemProxy } from './proxy.mjs';

/** `ssh_deps` 的输出节点（严格 JSON Schema 子集，与其它工具同构）。 */
export function depsOutputSchema({ obj, prop, arr }) {
  return obj(
    {
      ok: prop('boolean'),
      action: prop('string', '"check" or "install".'),
      host: prop('string'),
      target: prop('string', '"user@host:port".'),
      mode: prop('string', '"already-satisfied" | "local-relay" | "remote-direct" | "failed".'),
      python: prop('string', 'Remote python version, e.g. "3.11.9".'),
      arch: prop('string', 'Remote machine architecture, e.g. "x86_64".'),
      packages: arr(prop('string'), 'Requested packages.'),
      present: arr(prop('string'), 'Packages already importable on the remote.'),
      missing: arr(prop('string'), 'Packages missing before this call.'),
      installed: arr(prop('string'), 'Packages installed by this call.'),
      bytes: prop('number', 'Wheel bytes downloaded on this machine (0 for remote-direct).'),
      durationMs: prop('number'),
      evidence: arr(prop('string'), 'Raw outputs that prove the state.'),
      summary: prop('string'),
    },
    ['ok', 'action', 'host', 'target', 'mode', 'python', 'arch', 'packages', 'present', 'missing', 'installed', 'bytes', 'durationMs', 'evidence', 'summary'],
  );
}

/** 把字节/秒格式化成可读速率。 */
function humanRate(bytesPerSec) {
  const value = Number(bytesPerSec) || 0;
  return value <= 0 ? '0 B/s' : `${humanBytes(value)}/s`;
}

/** 把抛出的值变成消息。 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 在本地跑一条命令并返回结果（不抛错）。 */
function runLocal(command, args, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        error,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        ms: Math.max(1, Date.now() - started),
      });
    });
  });
}

/**
 * 构建 `ssh_deps` 工具定义。
 *
 * @param {object} env - 环境。
 * @param {Record<string, any>} env.service - ssh 服务（clientFor / resolveProfileFromArgs）。
 * @param {() => Record<string, any>} env.options - 读取配置。
 * @param {Record<string, any>} env.helpers - 复用的底层能力。
 * @returns {any} 工具定义。
 */
export function buildDepsTool({ service, options, helpers }) {
  const { execCommand, withSftp, mkdirp, resolveHome, resolveRemotePath, shellQuote, detectPlatform, obj, prop, arr, enumProp, text } = helpers;

  /** 远端执行一条命令，返回原始输出（不抛错）。 */
  async function runRemote(client, command, timeoutMs) {
    const result = await execCommand(client, command, { timeoutMs: Math.max(5000, timeoutMs), maxOutputBytes: 65536 });
    return {
      exitCode: result.exitCode,
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
      timedOut: result.timedOut === true,
      text: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
    };
  }

  /** 探测远端 Python：版本、架构、pip。 */
  async function probeRemotePython(client, pythonBin, timeoutMs) {
    const probe = await runRemote(
      client,
      `${shellQuote(pythonBin)} -V 2>&1; uname -s 2>/dev/null || echo unknown; uname -m 2>/dev/null || echo unknown; ${shellQuote(pythonBin)} -m pip -V 2>&1 | head -n 1`,
      Math.min(timeoutMs, 30000),
    );
    const lines = probe.text.split('\n').map((line) => line.trim()).filter(Boolean);
    return {
      raw: probe.text,
      versionLine: lines.find((line) => /Python\s+\d/u.test(line)) ?? '',
      python: parsePythonVersion(probe.text),
      os: (lines.find((line) => /^(Linux|Darwin|FreeBSD)$/u.test(line)) ?? '').toLowerCase(),
      arch: lines.find((line) => /^(x86_64|aarch64|arm64|amd64|i\d86)$/u.test(line)) ?? '',
      pipLine: lines.find((line) => /pip\s+\d/u.test(line)) ?? '',
      hasPip: lines.some((line) => /pip\s+\d/u.test(line)),
    };
  }

  /** 逐个 import，返回已安装（含版本）。 */
  async function checkRemoteImports(client, pythonBin, packages, timeoutMs) {
    const script = [
      'import importlib, json, sys',
      'out = {}',
      'for name in sys.argv[1:]:',
      '    key = name.replace("-", "_")',
      '    try:',
      '        mod = importlib.import_module(key)',
      '        out[name] = str(getattr(mod, "__version__", "unknown"))',
      '    except Exception:',
      '        pass',
      'print(json.dumps(out))',
    ].join('\n');
    const command = `${shellQuote(pythonBin)} -c ${shellQuote(script)} ${packages.map((name) => shellQuote(name)).join(' ')}`;
    const result = await runRemote(client, command, Math.min(timeoutMs, 120000));
    if (result.exitCode !== 0) return { ok: false, present: {}, raw: result.text };
    try {
      const line = result.text.split('\n').filter((row) => row.trim().startsWith('{')).pop() ?? '{}';
      return { ok: true, present: JSON.parse(line), raw: result.text };
    } catch {
      return { ok: false, present: {}, raw: result.text };
    }
  }

  return {
    name: 'ssh_deps',
    description:
      'Provision Python dependencies on a saved SSH server the fast way: first check what is already importable, '
      + 'then (only for what is missing) download wheels on THIS machine through the system proxy, upload them, '
      + 'install offline with pip --no-index --find-links, and verify each import afterwards. '
      + 'Remote servers are usually slower at reaching PyPI than this machine (measured: 501 KB/s remote vs 903 KB/s here through a proxy), '
      + 'so local relay is the default; if this machine turns out slower than the "localRelayFloorKBps" floor it falls back to '
      + 'installing directly on the server and says so. Unexpected conditions (no python, no pip, wheel mismatch, disk full, permission) '
      + 'return immediately with raw output instead of retrying. Linux/macOS remotes only.',
    parameters: obj(
      {
        host: prop('string', 'Saved server name. Optional when a default host is configured or only one server exists.'),
        action: enumProp(['check', 'install'], '"check" only reports presence; "install" provisions what is missing. Defaults to "install".'),
        packages: prop('string', `Packages to ensure, comma/space separated (max ${MAX_PACKAGES}). Names only — no version specifiers.`),
        python: prop('string', 'Remote python executable, default "python3".'),
        remoteDir: prop('string', 'Remote wheelhouse directory, default "~/.dsh-ssh/wheels".'),
        timeoutSec: prop('number', 'Budget for the whole operation in seconds (default 900).'),
      },
      ['packages'],
    ),
    output: { schema: depsOutputSchema({ obj, prop, arr }), render: (_args, value) => text(value.summary) },
    async execute(args) {
      const started = Date.now();
      const action = typeof args.action === 'string' && args.action !== '' ? args.action : 'install';
      const evidence = [];
      let host = '';
      let target = '';
      try {
        const opts = options();
        const packages = parsePackages(args.packages);
        if (packages.length === 0) throw new Error('packages 不能为空：给出要确保的依赖包名（逗号或空格分隔）。');
        const pythonBin = typeof args.python === 'string' && args.python.trim() !== '' ? args.python.trim() : 'python3';
        const profile = service.resolveProfileFromArgs(args);
        host = String(profile.name);
        target = `${profile.user}@${profile.host}:${profile.port}`;
        const timeoutMs = typeof args.timeoutSec === 'number' && args.timeoutSec > 0 ? Math.round(args.timeoutSec * 1000) : 900000;
        const client = await service.clientFor(profile);
        const platform = await detectPlatform(client);
        if (platform.kind !== 'posix') {
          throw new Error(`ssh_deps 目前只支持 Linux/macOS 远端（当前 ${target} 是 ${platform.kind}）：Windows 远端请用 ssh_exec 走 winget/choco。`);
        }

        // ① 先看机器有没有
        const probeInfo = await probeRemotePython(client, pythonBin, timeoutMs);
        evidence.push(`probe: ${probeInfo.raw.replace(/\n/gu, ' | ')}`);
        if (probeInfo.python === null) {
          throw new Error(`远端找不到可用的 Python（${pythonBin} -V 输出：${probeInfo.raw || '空'}）：先装 Python 或换 python 参数。`);
        }
        const check = await checkRemoteImports(client, pythonBin, packages, timeoutMs);
        const { missing, present } = splitByPresence({ packages, present: Object.keys(check.present ?? {}) });
        for (const name of present) evidence.push(`already satisfied: ${name} ${check.present?.[name] ?? ''}`.trim());

        const base = {
          action,
          host,
          target,
          python: probeInfo.versionLine.replace(/^Python\s+/u, ''),
          arch: probeInfo.arch,
          packages,
          present,
          missing,
          installed: [],
          bytes: 0,
          evidence,
        };

        if (action === 'check') {
          return {
            ...base,
            ok: true,
            mode: 'failed',
            durationMs: Date.now() - started,
            summary: missing.length === 0
              ? `✅ ${target} 已具备全部依赖：${packages.join(', ')}`
              : `ℹ️ ${target} 缺少 ${missing.length} 个依赖：${missing.join(', ')}（用 action="install" 补齐）`,
          };
        }
        if (missing.length === 0) {
          return {
            ...base,
            ok: true,
            mode: 'already-satisfied',
            durationMs: Date.now() - started,
            summary: `✅ ${target} 已具备全部依赖（未下载、未上传）：${packages.join(', ')}`,
          };
        }
        if (!probeInfo.hasPip) {
          throw new Error(`远端没有可用的 pip（${pythonBin} -m pip -V 输出：${probeInfo.pipLine || '空'}）：先 ${pythonBin} -m ensurepip --upgrade`);
        }

        // ② 本机下载（走系统代理）
        const platformTags = wheelPlatformTags({ os: probeInfo.os, arch: probeInfo.arch });
        if (platformTags.length === 0) {
          // 目标平台无法确定 wheel 标签（未知 OS/架构）：不做本机下载，直接走服务器直连，避免下错平台。
          evidence.push(`wheel tags unknown for os=${probeInfo.os || '?'} arch=${probeInfo.arch || '?'} → remote-direct`);
        }
        const localDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-ssh-wheels-'));
        let localOk = false;
        let localBytes = 0;
        let localTooSlow = false;
        let localError = platformTags.length === 0 ? '目标平台无法确定 wheel 平台标签，跳过本机下载以免下错平台' : '';
        try {
          if (platformTags.length === 0) throw new Error(localError);
          const proxy = await resolveSystemProxy({ manual: opts.proxyUrl, enabled: opts.systemProxy });
          const pipArgs = buildLocalPipDownloadArgs({ packages: missing, destDir: localDir, python: probeInfo.python, platformTags });
          // 本机解释器要挑一个真能跑 pip 的（商店占位符 python.exe 会静默失败）。
          const candidates = localPythonCandidates({ configured: opts.localPython, env: process.env, platform: process.platform });
          let local = null;
          let usedPython = '';
          for (const bin of candidates) {
            const attempt = await runLocal(bin, ['-m', 'pip', '-V'], 20000);
            if (attempt.error === null && /pip\s+\d/u.test(attempt.stdout + attempt.stderr)) {
              usedPython = bin;
              local = await runLocal(bin, ['-m', 'pip', ...pipArgs], timeoutMs);
              break;
            }
          }
          if (local === null) {
            localError = '本机找不到可用的 Python/pip（候选：' + candidates.join(', ') + '）：可在设置里配 localPython，或直接让服务器下载';
            local = { error: new Error(localError), stdout: '', stderr: localError, ms: 1 };
          } else {
            evidence.push(`local python: ${usedPython}`);
          }
          evidence.push(`local pip download (${proxy.url === '' ? 'direct' : `proxy ${proxy.url}`}): ${((local.stdout || local.stderr).trim().split('\n').slice(-3).join(' | ')) || (local.error === null ? 'ok' : local.error.message)}`);
          if (local.error !== null) {
            localError = String(local.stderr || local.stdout || local.error.message).slice(-600);
          } else {
            const names = await fsp.readdir(localDir);
            const files = [];
            for (const name of names) {
              try {
                const stats = await fsp.stat(path.join(localDir, name));
                if (stats.isFile()) files.push({ size: stats.size });
              } catch { /* ignore */ }
            }
            localBytes = totalBytes(files);
            localOk = files.length > 0;
            if (!localOk) {
              localError = '本机 pip download 没有产出 wheel（包名或平台标签不匹配）';
            } else {
              const speed = Math.round((localBytes / local.ms) * 1000);
              localTooSlow = isLocalDownloadTooSlow({ bytesPerSec: speed, bytes: localBytes, floorBytesPerSec: (Number(opts.localRelayFloorKBps) || 0) * 1024 });
              evidence.push(`local download: ${humanBytes(localBytes)} in ${local.ms} ms (${humanRate(speed)})`);
            }
          }
        } catch (error) {
          localError = errorText(error);
        }

        // ③ 本机不可用/太慢 → 回退服务器直连
        if (!localOk || localTooSlow) {
          const command = `${shellQuote(pythonBin)} -m pip install --no-input --disable-pip-version-check ${missing.map((name) => shellQuote(name)).join(' ')}`;
          const remote = await runRemote(client, command, timeoutMs);
          evidence.push(`remote pip install: exit=${remote.exitCode ?? 'unknown'} ${remote.text.split('\n').slice(-3).join(' | ')}`);
          const verdict = classifyPipInstall({ exitCode: remote.exitCode ?? -1, stdout: remote.stdout, stderr: remote.stderr });
          if (!verdict.ok) {
            throw new Error(`服务器直连安装失败（${verdict.reason}）：${remote.text.slice(-500)}\n${describeInstallFailure(verdict.reason)}`);
          }
          const verify = await checkRemoteImports(client, pythonBin, missing, timeoutMs);
          for (const name of Object.keys(verify.present ?? {})) evidence.push(`verified: ${name} ${verify.present[name]}`);
          const stillMissing = splitByPresence({ packages: missing, present: Object.keys(verify.present ?? {}) }).missing;
          await fsp.rm(localDir, { recursive: true, force: true }).catch(() => {});
          return {
            ...base,
            ok: stillMissing.length === 0,
            mode: 'remote-direct',
            installed: missing.filter((name) => stillMissing.indexOf(name) === -1),
            durationMs: Date.now() - started,
            summary: [
              `${stillMissing.length === 0 ? '✅' : '❌'} ${target} 走**服务器直连**安装（本机下载不可用或太慢）`,
              `- 原因：${localOk ? `本机下载只有 ${humanRate(0)} 以下，低于阈值` : `本机下载失败（${localError.slice(0, 160)}）`}`,
              `- 结果：${stillMissing.length === 0 ? `已安装 ${missing.join(', ')}` : `仍缺 ${stillMissing.join(', ')}`}`,
            ].join('\n'),
          };
        }

        // ④ 上传 wheelhouse → 远端离线安装 → 验证
        const remoteDir = typeof args.remoteDir === 'string' && args.remoteDir.trim() !== '' ? args.remoteDir.trim() : '~/.dsh-ssh/wheels';
        const resolvedDir = resolveRemotePath(remoteDir, '~/.dsh-ssh', await resolveHome(client), platform);
        try {
          await withSftp(client, async (sftp) => {
            await mkdirp(sftp, resolvedDir);
            await helpers.uploadDirectory(sftp, localDir, resolvedDir);
          });
          evidence.push(`uploaded ${humanBytes(localBytes)} → ${resolvedDir}`);
          const installArgs = buildRemoteOfflineInstallArgs({ packages: missing, wheelDir: resolvedDir });
          const literals = new Set(['-m', 'pip', 'install', '--no-index', '--no-input', '--disable-pip-version-check', '--find-links']);
          const command = `${shellQuote(pythonBin)} ${installArgs.map((part) => (literals.has(part) ? part : shellQuote(part))).join(' ')}`;
          const remote = await runRemote(client, command, timeoutMs);
          evidence.push(`offline install: exit=${remote.exitCode ?? 'unknown'} ${remote.text.split('\n').slice(-4).join(' | ')}`);
          const verdict = classifyPipInstall({ exitCode: remote.exitCode ?? -1, stdout: remote.stdout, stderr: remote.stderr });
          if (!verdict.ok) {
            throw new Error(`远端离线安装失败（${verdict.reason}）：${remote.text.slice(-500)}\n${describeInstallFailure(verdict.reason)}`);
          }
          const verify = await checkRemoteImports(client, pythonBin, missing, timeoutMs);
          for (const name of Object.keys(verify.present ?? {})) evidence.push(`verified: ${name} ${verify.present[name]}`);
          const stillMissing = splitByPresence({ packages: missing, present: Object.keys(verify.present ?? {}) }).missing;
          return {
            ...base,
            ok: stillMissing.length === 0,
            mode: 'local-relay',
            installed: missing.filter((name) => stillMissing.indexOf(name) === -1),
            bytes: localBytes,
            durationMs: Date.now() - started,
            summary: [
              `${stillMissing.length === 0 ? '✅' : '❌'} ${target} 依赖已就绪（本机下载 → 上传 → 离线安装）`,
              `- 本次安装：${missing.join(', ')}；原本已有：${present.length > 0 ? present.join(', ') : '无'}`,
              `- 本机下载 ${humanBytes(localBytes)}（走系统代理），上传到 ${resolvedDir} 后 pip --no-index 安装`,
              `- 远端 python ${probeInfo.versionLine.replace(/^Python\s+/u, '')} / ${probeInfo.arch}；耗时 ${Date.now() - started} ms`,
              stillMissing.length === 0 ? '' : `- 仍缺：${stillMissing.join(', ')}`,
            ].filter(Boolean).join('\n'),
          };
        } finally {
          await fsp.rm(localDir, { recursive: true, force: true }).catch(() => {});
        }
      } catch (error) {
        return {
          ok: false,
          action,
          host,
          target,
          mode: 'failed',
          python: '',
          arch: '',
          packages: [],
          present: [],
          missing: [],
          installed: [],
          bytes: 0,
          durationMs: Date.now() - started,
          evidence,
          summary: `❌ ${errorText(error)}`,
        };
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `SSH 依赖：${String(args.action ?? 'install')} ${String(args.packages ?? '').slice(0, 40)}`,
      kind: 'execute',
    }),
  };
}
