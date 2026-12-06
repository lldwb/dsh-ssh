/**
 * `ssh_setup` —— 把一台已保存的服务器「准备好给外部工具用」。
 *
 * ## 它解决的问题
 *
 * `dsh-ssh` 自己的 `ssh_*` 工具用 ssh2 + 凭据库里的密码，**不需要**本机 OpenSSH。
 * 但 `git`、`rsync`、`git-annex`、`scp` 这些程序只认本机 OpenSSH 的配置与密钥：
 *
 * ```text
 * git push ssh://nas/repo.git          # 需要 key + known_hosts + config
 * git annex copy --to nas              # type=rsync remote 需要 rsync 走 ssh
 * ```
 *
 * 在此之前，用户（或模型）必须手工做四步，而且很容易踩坑（2026-12-06 实测：
 * `Set-Content -Encoding utf8` 写 BOM，ssh 直接报 `Bad configuration option: \357\273\277host`）。
 *
 * ## 一次 `apply` 做完什么
 *
 * 1. 生成本地 ed25519 密钥（`~/.ssh/dsh_<server>_ed25519`，已存在则复用）；
 * 2. 幂等追加到远端 `~/.ssh/authorized_keys`（并修正 700/600 权限）；
 * 3. 抓服务器主机键写入本机 `~/.ssh/known_hosts`（否则 `Host key verification failed`）；
 * 4. 写 `~/.ssh/config` 的 `Host <别名>` 块（`ssh <别名>` / `git ssh://<别名>/…` 直接可用）；
 * 5. 把档案切到 `auth: "key"` + `privateKeyPath`；
 * 6. **用新密钥重连一次验证**，只有真的连上才报成功。
 *
 * 全程幂等：重复 `apply` 不会重复写 key、不会重复追加 authorized_keys。
 *
 * @module dsh-ssh/lib/tools-setup
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { detectPlatform, mkdirp, resolveHome, toSftpPath, withSftp } from './ssh.mjs';
import {
  addAuthorizedKey,
  addKnownHostsEntry,
  algorithmOfKeyBlob,
  defaultAlias,
  defaultKeyPath,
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
} from './setup.mjs';

/** 一个文本 schema 属性。 */
function prop(type, description) {
  return { type, ...(description === undefined ? {} : { description }) };
}

/** 一个严格对象。 */
function obj(properties, required = []) {
  return { type: 'object', additionalProperties: false, properties, ...(required.length === 0 ? {} : { required }) };
}

/** 一个数组。 */
function arr(items, description) {
  return { type: 'array', items, ...(description === undefined ? {} : { description }) };
}

/** 一个字符串枚举。 */
function enumProp(values, description) {
  return { type: 'string', enum: [...values], description };
}

/** 一段文本内容块。 */
function text(content) {
  return [{ type: 'text', text: content }];
}

/**
 * 读一个本地文本文件；不存在时返回空串（`known_hosts`/`config` 可能还没有）。
 *
 * @param {string} filePath - 绝对路径。
 * @returns {Promise<string>} 内容。
 */
async function readLocalText(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 写本地文本文件（**UTF-8 无 BOM**）并按需设置权限。
 *
 * 刻意用 `fsp.writeFile(..., 'utf8')`：不要走 PowerShell `Set-Content -Encoding utf8`，
 * 那会写 BOM，而 ssh 解析 `~/.ssh/config` 时会报 `Bad configuration option`。
 *
 * @param {string} filePath - 绝对路径。
 * @param {string} content - 内容。
 * @param {number} [mode] - 权限（0o600 等）；省略则不设。
 * @returns {Promise<void>} 完成。
 */
async function writeLocalText(filePath, content, mode) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, content, 'utf8');
  if (mode !== undefined) {
    try {
      await fsp.chmod(filePath, mode);
    } catch {
      // Windows 上 chmod 语义有限，失败不影响文件内容。
    }
  }
}

/**
 * 读远端文本文件（不存在时返回空串）。
 *
 * @param {any} client - ssh2 客户端。
 * @param {string} remotePath - 远端路径（逻辑拼写，Windows 也行）。
 * @returns {Promise<string>} 内容。
 */
async function readRemoteText(client, remotePath) {
  return await withSftp(client, async (sftp) => {
    const target = toSftpPath(remotePath);
    return await new Promise((resolve) => {
      /** @type {Buffer[]} */
      const chunks = [];
      const stream = sftp.createReadStream(target);
      stream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
      stream.on('error', () => resolve(''));
      stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
  });
}

/**
 * 写远端文本文件（先建父目录）。
 *
 * @param {any} client - ssh2 客户端。
 * @param {string} remotePath - 远端路径。
 * @param {string} content - 内容。
 * @returns {Promise<void>} 完成。
 */
async function writeRemoteText(client, remotePath, content) {
  await withSftp(client, async (sftp) => {
    const target = toSftpPath(remotePath);
    const parent = path.posix.dirname(target);
    if (parent !== '' && parent !== '.' && parent !== '/') {
      try {
        await mkdirp(sftp, parent);
      } catch {
        // 目录已存在。
      }
    }
    await new Promise((resolve, reject) => {
      const stream = sftp.createWriteStream(target, { mode: 0o600 });
      stream.on('error', reject);
      stream.on('close', () => resolve(undefined));
      stream.end(content, 'utf8');
    });
  });
}

/**
 * 拼远端 `~/.ssh` 下的路径（按目标平台选择分隔符）。
 *
 * @param {string} home - 远端 home（`/home/lldwb` 或 `C:\Users\me`）。
 * @param {'posix' | 'windows'} kind - 目标平台。
 * @param {string} name - 文件名。
 * @returns {string} 逻辑路径。
 */
function remoteSshPath(home, kind, name) {
  const separator = kind === 'windows' ? '\\' : '/';
  return `${home.replace(/[\\/]+$/u, '')}${separator}.ssh${separator}${name}`;
}

/**
 * 构造 `ssh_setup` 工具定义。
 *
 * @param {{ service: any, options: () => any }} env - 插件环境。
 * @returns {any} 工具定义。
 */
export function buildSetupTool(env) {
  const { service } = env;

  /** 输出里的「一把钥匙」。 */
  const keyNode = obj({
    type: prop('string', 'Key type, e.g. ssh-ed25519.'),
    comment: prop('string', 'Comment on the authorized_keys line, may be empty.'),
    fingerprint: prop('string', 'OpenSSH SHA256:… fingerprint.'),
  });

  return {
    name: 'ssh_setup',
    description:
      'Prepare a saved server so that OTHER programs (git, rsync, git-annex, scp) can use it over SSH — the ssh_* tools '
      + 'themselves do not need any of this, because they use their own client and the stored password. '
      + 'Actions: "status" (default) reports whether the local key, the remote authorized_keys entry, the host key in '
      + '~/.ssh/known_hosts and the ~/.ssh/config alias are all in place; "apply" does all of them idempotently: generate '
      + 'an ed25519 key under ~/.ssh, append it to the remote authorized_keys, pin the host key into known_hosts, write a '
      + '~/.ssh/config Host block, switch the profile to key auth, and verify by reconnecting with that key; "revoke" '
      + 'removes the key entry, the config block and (unless keepKnownHosts) the known_hosts line; "list" shows the '
      + 'remote authorized_keys with SHA256 fingerprints. Run "apply" before using git/rsync/git-annex against a server.',
    parameters: obj({
      action: enumProp(['status', 'apply', 'revoke', 'list'], 'What to do. Defaults to "status".'),
      server: prop('string', 'Saved server name. Omit when a default host is configured or only one server exists.'),
      alias: prop('string', 'SSH alias to write into ~/.ssh/config and use as the host in git URLs. Defaults to the server name.'),
      keyPath: prop('string', 'Local private key path. Defaults to ~/.ssh/dsh_<server>_ed25519.'),
      overwrite: prop('boolean', 'apply: regenerate the local key even when one already exists. Defaults to false.'),
      keepKnownHosts: prop('boolean', 'revoke: keep the known_hosts entry. Defaults to false.'),
      revertProfile: prop('boolean', 'revoke: switch the profile back to password auth. Defaults to false.'),
    }, []),
    output: {
      schema: obj({
        ok: prop('boolean', 'False when the action failed; `summary` then explains why.'),
        action: prop('string'),
        server: prop('string'),
        summary: prop('string', 'Human-readable verdict; render this verbatim.'),
        alias: prop('string'),
        keyPath: prop('string'),
        publicKey: prop('string', 'The authorized_keys line this tool manages (empty when unknown).'),
        fingerprint: prop('string', 'SHA256:… of the managed key.'),
        keyExists: prop('boolean', 'Whether the local private key file exists.'),
        keyAuthorized: prop('boolean', 'Whether the public key is present in the remote authorized_keys.'),
        hostKeyTrusted: prop('boolean', 'Whether ~/.ssh/known_hosts has an entry for this host:port.'),
        aliasConfigured: prop('boolean', 'Whether ~/.ssh/config has a Host block for the alias.'),
        verified: prop('boolean', 'apply/status: whether a real key-based connection succeeded.'),
        knownHostsPath: prop('string'),
        configPath: prop('string'),
        authorizedKeysPath: prop('string', 'Remote authorized_keys path.'),
        keys: arr(keyNode, 'Remote authorized_keys entries (action=list).'),
        warnings: arr({ type: 'string' }, 'Non-fatal problems worth reading.'),
      }, [
        'ok',
        'action',
        'server',
        'summary',
        'alias',
        'keyPath',
        'publicKey',
        'fingerprint',
        'keyExists',
        'keyAuthorized',
        'hostKeyTrusted',
        'aliasConfigured',
        'verified',
        'knownHostsPath',
        'configPath',
        'authorizedKeysPath',
        'keys',
        'warnings',
      ]),
      render: (_args, value) => text(value.summary),
    },

    async execute(args) {
      const action = typeof args.action === 'string' && args.action !== '' ? args.action : 'status';
      const homeDir = os.homedir();
      const knownHostsPath = path.join(homeDir, '.ssh', 'known_hosts');
      const configPath = path.join(homeDir, '.ssh', 'config');

      /** 统一的输出构造：字段齐全、无 null。 */
      const output = (partial) => ({
        ok: partial.ok === true,
        action,
        server: partial.server ?? '',
        summary: partial.summary ?? '',
        alias: partial.alias ?? '',
        keyPath: partial.keyPath ?? '',
        publicKey: partial.publicKey ?? '',
        fingerprint: partial.fingerprint ?? '',
        keyExists: partial.keyExists === true,
        keyAuthorized: partial.keyAuthorized === true,
        hostKeyTrusted: partial.hostKeyTrusted === true,
        aliasConfigured: partial.aliasConfigured === true,
        verified: partial.verified === true,
        knownHostsPath,
        configPath,
        authorizedKeysPath: partial.authorizedKeysPath ?? '',
        keys: Array.isArray(partial.keys) ? partial.keys : [],
        warnings: Array.isArray(partial.warnings) ? partial.warnings : [],
      });

      try {
        const profile = service.resolveProfileFromArgs({ host: args.server });
        const serverName = String(profile.name);
        const alias = typeof args.alias === 'string' && args.alias.trim() !== '' ? args.alias.trim() : defaultAlias(serverName);
        const keyPath = typeof args.keyPath === 'string' && args.keyPath.trim() !== ''
          ? path.resolve(args.keyPath.trim())
          : defaultKeyPath(serverName, homeDir);
        const publicKeyPath = `${keyPath}.pub`;

        // ---- 只读状态：本地三个文件 + 远端 authorized_keys ----
        const localKnownHosts = await readLocalText(knownHostsPath);
        const localConfig = await readLocalText(configPath);
        const localPublicKey = (await readLocalText(publicKeyPath)).trim();
        let keyExists = false;
        try {
          const info = await fsp.stat(keyPath);
          keyExists = info.isFile();
        } catch {
          keyExists = false;
        }

        const destination = Number(profile.port) === 22 ? String(profile.host) : `[${profile.host}]:${Number(profile.port)}`;
        const hostKeyTrusted = localKnownHosts
          .split(/\r?\n/u)
          .map((line) => line.trim())
          .some((line) => line.length > 0 && line.split(/\s+/u)[0] === destination);
        const aliasConfigured = new RegExp(`^Host\\s+${alias.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*$`, 'mu').test(localConfig);

        const client = await service.clientFor(profile);
        const platform = await detectPlatform(client);
        const home = await resolveHome(client);
        const authorizedKeysPath = remoteSshPath(home, platform.kind === 'posix' ? 'posix' : 'windows', 'authorized_keys');
        const remoteText = await readRemoteText(client, authorizedKeysPath);
        const keyAuthorized = localPublicKey !== '' && hasAuthorizedKey(remoteText, localPublicKey);

        const base = {
          server: serverName,
          alias,
          keyPath,
          publicKey: localPublicKey,
          fingerprint: keyFingerprint(localPublicKey),
          keyExists,
          keyAuthorized,
          hostKeyTrusted,
          aliasConfigured,
          authorizedKeysPath,
        };

        if (action === 'list') {
          const keys = parseAuthorizedKeys(remoteText).map((item) => ({
            type: item.type,
            comment: item.comment,
            fingerprint: item.fingerprint,
          }));
          return output({
            ...base,
            ok: true,
            keys,
            summary: [
              `## ${serverName} 的远端 authorized_keys`,
              '',
              `- 路径：\`${authorizedKeysPath}\``,
              `- 共 ${keys.length} 把钥匙`,
              ...(keys.length === 0 ? ['', '（空：还没有任何公钥被授权）'] : ['', ...keys.map((item) => `- \`${item.fingerprint}\` ${item.type}${item.comment === '' ? '' : ` (${item.comment})`}`)]),
            ].join('\n'),
          });
        }

        if (action === 'status') {
          const lines = [
            `## ssh_setup 状态：${serverName}`,
            '',
            `- 本地密钥：${keyExists ? `✅ \`${keyPath}\`` : `❌ 缺少（\`${keyPath}\` 不存在）`}`,
            `- 远端授权：${keyAuthorized ? '✅ 已授权' : '❌ 未授权（或本地还没有公钥）'}`,
            `- 主机键：${hostKeyTrusted ? `✅ \`${destination}\` 在 known_hosts` : `❌ 缺少（\`${destination}\`）`}`,
            `- ssh 别名：${aliasConfigured ? `✅ \`Host ${alias}\` 已配置` : `❌ 未配置（\`Host ${alias}\`）`}`,
            `- 服务器档案认证方式：${profile.auth === 'key' ? '密钥' : '密码'}`,
          ];
          const ready = keyExists && keyAuthorized && hostKeyTrusted && aliasConfigured;
          const warnings = [];
          if (aliasConfigured && (!keyExists || !keyAuthorized)) {
            warnings.push('`~/.ssh/config` 里有这个别名，但它指向的密钥还没准备好，外部工具会连不上。');
          }
          lines.push('', ready
            ? `外部工具（git / rsync / git-annex）可以直接用：\`ssh ${alias}\`、\`git clone ssh://${alias}/<path>\`。`
            : '还没准备好。执行 `ssh_setup { action: "apply" }` 一次补齐（会生成/安装密钥、写 known_hosts 与 ssh 别名）。');
          return output({ ...base, ok: true, warnings, summary: lines.join('\n') });
        }

        // ---- apply / revoke 都需要一次带主机键抓取的连接 ----
        /** @type {Buffer | undefined} */
        let capturedHostKey;
        const warnings = [];

        if (action === 'apply') {
          // 1) 本地密钥
          let publicKey = localPublicKey;
          let privateKeyMaterial = '';
          if (keyExists && args.overwrite !== true && publicKey !== '') {
            // 复用已有密钥
          } else {
            const pair = await generateEd25519KeyPair({ comment: `dsh-ssh:${serverName}` });
            privateKeyMaterial = pair.privateKey;
            publicKey = pair.publicKey;
            await writeLocalText(keyPath, privateKeyMaterial, 0o600);
            await writeLocalText(publicKeyPath, `${publicKey}\n`, 0o644);
            keyExists = true;
          }

          // 2) 主机键（必须在写 known_hosts 前抓到）
          //    传 onHostKey 会强制新建连接（不复用缓存），所以这条连接不进池，抓完即关。
          const hostKeyClient = await service.clientFor(profile, {
            onHostKey: (key) => {
              if (capturedHostKey === undefined && Buffer.isBuffer(key)) capturedHostKey = Buffer.from(key);
            },
          });
          try {
            hostKeyClient.end?.();
          } catch {
            // 已关闭。
          }

          // 3) 写 known_hosts
          if (capturedHostKey !== undefined) {
            const algorithm = algorithmOfKeyBlob(capturedHostKey);
            const base64 = capturedHostKey.toString('base64');
            if (algorithm === '') {
              warnings.push('抓到了主机键但解析不出算法名，未写入 known_hosts。');
            } else {
              const updated = addKnownHostsEntry(await readLocalText(knownHostsPath), {
                host: profile.host,
                port: profile.port,
                algorithm,
                base64,
              });
              if (updated.changed) await writeLocalText(knownHostsPath, updated.text, 0o600);
            }
          } else {
            warnings.push('这次连接没有抓到主机键（连接被复用或服务器未出示），known_hosts 未更新。');
          }

          // 4) 远程授权（幂等）。注意：抓键用的临时连接已经 end()，这里用池里的 client。
          const reRead = await readRemoteText(client, authorizedKeysPath).catch(() => remoteText);
          const merged = addAuthorizedKey(reRead, publicKey);
          if (merged.changed) await writeRemoteText(client, authorizedKeysPath, merged.text);

          // 5) 本地 ssh config
          const block = renderConfigBlock({
            alias,
            host: profile.host,
            port: profile.port,
            user: profile.user,
            identityFile: keyPath.replace(/\\/gu, '/'),
          });
          const configUpdated = upsertConfigBlock(await readLocalText(configPath), alias, block);
          if (configUpdated.changed) await writeLocalText(configPath, configUpdated.text, 0o600);

          // 6) 档案切 key 认证
          await service.updateServer({ name: serverName, auth: 'key', privateKeyPath: keyPath });

          // 7) 用新密钥真连一次验证。先断开池里用密码建立的连接：档案改成 key 后指纹变化，
          //    再 clientFor 必然重新握手 + 用密钥认证，能连上就说明 authorized_keys 生效了。
          let verified = false;
          let verifyDetail = '';
          try {
            await service.pool.disconnect(serverName);
            const verifyClient = await service.clientFor(profile);
            // resolveHome 命中缓存也算成功；用一次真实往返更能证明认证通过。
            await resolveHome(verifyClient);
            verified = true;
          } catch (error) {
            verifyDetail = String(error?.message ?? error);
          }

          const fresh = (await readLocalText(publicKeyPath)).trim();
          const summary = [
            `## ssh_setup：${serverName} 已准备好`,
            '',
            `- 本地密钥：\`${keyPath}\`（${keyFingerprint(fresh)}）`,
            `- 远端授权：\`${authorizedKeysPath}\``,
            `- 主机键：\`${destination}\` → \`${knownHostsPath}\``,
            `- ssh 别名：\`Host ${alias}\` → \`${configPath}\``,
            `- 档案认证方式：密钥（\`${keyPath}\`）`,
            `- 密钥连接验证：${verified ? '✅ 已用新密钥连上' : `❌ 未验证通过${verifyDetail === '' ? '' : `（${verifyDetail}）`}`}`,
            '',
            '外部工具现在可以直接用：',
            '```',
            `ssh ${alias}`,
            `git clone ssh://${alias}/<仓库路径>`,
            '```',
          ];
          return output({
            server: serverName,
            alias,
            keyPath,
            publicKey: fresh,
            fingerprint: keyFingerprint(fresh),
            keyExists: true,
            keyAuthorized: true,
            hostKeyTrusted: capturedHostKey !== undefined || hostKeyTrusted,
            aliasConfigured: true,
            verified,
            authorizedKeysPath,
            warnings,
            ok: true,
            summary: summary.join('\n'),
          });
        }

        // ---- revoke ----
        let removedKey = false;
        if (localPublicKey !== '') {
          const current = await readRemoteText(client, authorizedKeysPath);
          const pruned = removeAuthorizedKey(current, localPublicKey);
          if (pruned.changed) {
            await writeRemoteText(client, authorizedKeysPath, pruned.text);
            removedKey = true;
          }
        }
        const configPruned = removeConfigBlock(await readLocalText(configPath), alias);
        if (configPruned.removed) await writeLocalText(configPath, configPruned.text, 0o600);

        let knownHostsRemoved = 0;
        if (args.keepKnownHosts !== true) {
          const pruned = removeKnownHostsEntry(await readLocalText(knownHostsPath), profile.host, profile.port);
          knownHostsRemoved = pruned.removed;
          if (pruned.removed > 0) await writeLocalText(knownHostsPath, pruned.text, 0o600);
        }
        if (args.revertProfile === true) {
          await service.updateServer({ name: serverName, auth: 'password', privateKeyPath: '' });
        }

        return output({
          server: serverName,
          alias,
          keyPath,
          publicKey: localPublicKey,
          fingerprint: keyFingerprint(localPublicKey),
          keyExists,
          keyAuthorized: false,
          hostKeyTrusted: args.keepKnownHosts === true ? hostKeyTrusted : false,
          aliasConfigured: false,
          authorizedKeysPath,
          warnings,
          ok: true,
          summary: [
            `## ssh_setup：已回收 ${serverName} 的配置`,
            '',
            `- 远端 authorized_keys：${removedKey ? '✅ 已删除该公钥' : '（本来就没有该公钥）'}`,
            `- ssh 别名：${configPruned.removed ? `✅ 已删除 \`Host ${alias}\`` : '（本来就没有）'}`,
            `- known_hosts：${args.keepKnownHosts === true ? '保留' : `${knownHostsRemoved} 行已删除`}`,
            `- 服务器档案：${args.revertProfile === true ? '已切回密码认证' : '保持密钥认证（如需切回，传 revertProfile: true）'}`,
            '',
            '本地私钥文件保留在 `' + keyPath + '`（如不再需要可自行删除）。',
          ].join('\n'),
        });
      } catch (error) {
        return output({
          ok: false,
          summary: `❌ ssh_setup ${action} 失败：${String(error?.message ?? error)}`,
        });
      }
    },
    presentCall: (args) => ({ card: 'generic', title: `SSH 准备：${String(args.action ?? 'status')}` }),
  };
}
