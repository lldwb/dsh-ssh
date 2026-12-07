/**
 * dsh-ssh — connect to SSH servers from DeepSeek Harness.
 *
 * ## The pain this removes
 *
 * Connecting to a rented GPU box from an agent session used to mean writing a
 * throwaway Python script around paramiko for every step: probe the environment,
 * upload the dataset, start training, poll the log, pull the weights back. Each
 * script is a file to write, run, and delete, and the password ends up pasted
 * into a command line. This plugin replaces all of it with five tools and one
 * persistent server list, plus a settings page for the credentials.
 *
 * ## Mounted globally, on purpose
 *
 * `cordis.patch.yml` inserts this row at the top level rather than inside an
 * agent preset: connecting to a machine is a general capability, wanted in the
 * standard mode as well as the creation mode. (Contrast `dsh-plugin-devkit`,
 * whose tools exist only inside the `cordis` preset.)
 *
 * ## On-demand: the tools appear after the skill is loaded (1.2.0)
 *
 * The six `ssh_*` schemas are ~20 000 characters, and connecting to a machine is a
 * situational capability: most turns never touch it. Since 1.2.0 the tools are
 * **not** in the model's tool table by default; loading the bundled `ssh-remote`
 * skill (via the `skill` tool, or `/ssh-remote`) makes them appear from the next
 * model step. `onDemand: false` in the row config restores the old always-on
 * behaviour, and modes without a `skill` tool (minimal) fail open and keep the
 * tools registered — see `createToolGate`.
 *
 * ## Layering
 *
 * ```
 * index.js        Config, registration, on-demand gate, settings policy, RPC wiring
 * lib/service.mjs store + secrets + pool, shared by tools and the settings page
 * lib/tools.mjs   the six tool definitions (strict JSON Schema)
 * lib/skill.mjs   the `ssh-remote` runtime skill (manual + gate trigger)
 * lib/rpc.mjs     the settings page's HTTP channel
 * lib/ssh.mjs     connections, exec, SFTP, jobs
 * lib/profiles.mjs durable, secret-free server descriptions
 * lib/secrets.mjs passwords: dsh credential service, or an encrypted file
 * ```
 *
 * ## The two things that must stay true
 *
 * 1. **No secret ever reaches a tool result, a log line, or `servers.json`.**
 *    Passwords live in the credential store; the profile file holds only a
 *    reference name.
 * 2. **The row id is load-bearing.** It is the settings namespace the client half
 *    expects (`SETTINGS_NAMESPACE`); renaming it silently removes the page.
 *
 * @module dsh-ssh
 */

import z from '@deepseek-ai/schemastery';

import { resolveDshHome } from './lib/profiles.mjs';
import { createSshService } from './lib/service.mjs';
import { startStaleWatcher } from './lib/stale-watch.mjs';
import { SKILL_DEFINITION, SKILL_NAME } from './lib/skill.mjs';
import { buildTools, withConnectionLease } from './lib/tools.mjs';
import { mountRpc } from './lib/rpc.mjs';
import { desktopControlRegistered, locateDesktopControl } from './lib/desktop-control.mjs';
import { createRemoteDesktop } from './lib/remote-desktop.mjs';
import { REMOTE_DESKTOP_SKILL_DEFINITION, REMOTE_DESKTOP_SKILL_NAME } from './lib/skill-remote-desktop.mjs';
import { buildRemoteDesktopTools } from './lib/tools-remote-desktop.mjs';

/** Cordis plugin name, used by loader diagnostics. */
export const name = 'dsh-ssh';

/**
 * The settings namespace, which is the Loader row id.
 *
 * The settings service addresses a plugin's config section by the row id, not by
 * the package name; the client half repeats this string because it cannot import
 * from the Host package. Changing one without the other makes the settings page
 * vanish without an error.
 */
export const SETTINGS_NAMESPACE = name;

/**
 * `tools` is a hard dependency: registering tools is the point of the plugin.
 *
 * Everything else — `credentials`, `settings`, `connection`, `webServer` — is
 * reached with `ctx.get()` / `ctx.inject()` and degrades gracefully, so a profile
 * without the web half still gets the tools and a profile without the credential
 * service still works with key authentication.
 */
export const inject = ['tools'];

/**
 * Build stamp, surfaced by `ssh_host action="list"` diagnostics and the log line.
 *
 * Bumped whenever the observable behaviour changes, so "did the running process
 * pick up my edit" is answerable from the output alone.
 */
export const BUILD = '2026-12-07.5';

/**
 * Volatile fields are editable from the settings page; the rest is load-time
 * configuration. Every key written in `cordis.patch.yml` must be declared here —
 * an id-targeted patch replaces the whole `config` block, and an undeclared key
 * is rejected or dropped at load time.
 */
export const Config = z.object({
  defaultHost: z.string().default('').volatile(),
  maxOutputBytes: z.number().step(1).min(1024).max(1048576).default(65536).volatile(),
  connectTimeoutMs: z.number().step(1000).min(1000).max(120000).default(15000).volatile(),
  // 主机键校验策略（0.3.0）。ssh2 默认**不校验**主机键，中间人可以静默接管连接；
  // 这里给出与 OpenSSH 对齐的三档：
  //   off        → 不校验（旧行为，仅在明确要求时用）
  //   accept-new → 未知主机首次连接时写进 known_hosts 后放行（TOFU）；已知主机键不同则拒绝
  //   strict     → 未知主机也拒绝
  // 默认 accept-new：不破坏「第一次连新机器」，但机器换键（重装/中间人）会失败并给出修复指引。
  hostKeyPolicy: z.union([z.const('off'), z.const('accept-new'), z.const('strict')]).default('accept-new').volatile(),
  // known_hosts 路径；留空 = `~/.ssh/known_hosts`（与 OpenSSH 共用，ssh_setup 写的条目对插件同样生效）。
  knownHostsFile: z.string().default('').volatile(),
  // 连接级失败（握手超时 / 通道打不开 / DNS 失败）的自动重试次数。命令本身非零退出不重试。
  retries: z.number().step(1).min(0).max(3).default(1).volatile(),
  // 每次重试前的退避（毫秒）。
  retryBackoffMs: z.number().step(50).min(0).max(5000).default(400).volatile(),
  // 0.5.0：本机下载后端。auto = 有 curl 就用 curl（可走系统代理），否则用 fetch；
  // curl 能直接吃 Windows 系统代理，fetch（undici）默认直连。
  downloadBackend: z.union([z.const('auto'), z.const('curl'), z.const('fetch')]).default('auto').volatile(),
  // 本机下载依赖用的 Python 解释器（ssh_deps 的 `pip download`）。留空 = 自动挑：
  // DSH 自带 runtime 的 Python → PATH 里的 python/python3。
  localPython: z.string().default('').volatile(),
  // 本机下载是否使用系统代理（Windows 系统代理不写进环境变量，只能读注册表）。
  systemProxy: z.boolean().default(true).volatile(),
  // 手动指定代理（优先于系统代理探测）；空 = 自动探测。
  proxyUrl: z.string().default('').volatile(),
  // 本机下载速度低于该阈值（KB/s）时，auto 模式回退为「服务器直连下载」。
  // 0 = 永不回退（始终本地下载后上传）。
  localRelayFloorKBps: z.number().step(1).min(0).max(1000000).default(256).volatile(),
  // 同一主机连续连接失败多少次后熔断（熔断期内直接返回可执行错误，不再空转重试）。
  connectFailureThreshold: z.number().step(1).min(1).max(10).default(3).volatile(),
  // 熔断冷却时长（毫秒）。冷却期内调用直接失败并提示检查网络/主机。
  connectCooldownMs: z.number().step(1000).min(1000).max(600000).default(60000).volatile(),
  // ── 标星与失效清理（0.8.0）─────────────────────────────────────────────────
  // 未标星服务器的健康探测间隔（小时）：0 = 不探测，1–168（一周）。
  // 标星服务器完全不参与探测，也不会被自动删除。
  staleCheckHours: z.number().step(1).min(0).max(168).default(6).volatile(),
  // 未标星服务器连续连不上多少天后自动删除档案：0 = 只记录、不删除；1–365。
  // 计时从「最近一次成功连接之后的第一次失败」开始，期间只要成功一次就清零。
  staleDeleteDays: z.number().step(1).min(0).max(365).default(30).volatile(),
  // Which side does the downloading in `ssh_fetch`. On by default: a rented GPU
  // box often has slow, metered or filtered outbound access while the desktop has
  // a proxy, so "download here, then upload" is the safer default; switching it
  // off lets the server pull the file itself.
  preferLocalRelay: z.boolean().default(true).volatile(),
  // On-demand tool registration (1.2.0). The six `ssh_*` tools stay out of the
  // model's tool table until `ssh-remote` is loaded, which keeps ~20 000 characters
  // of schema off every request. Deliberately NOT `.volatile()`: gating is decided
  // once in `apply()`, so this switch takes effect on the next plugin load
  // (disable/enable or restart), not on the next tool call.
  onDemand: z.boolean().default(true),
  // ── Remote Windows desktop component (1.4.0) ──────────────────────────────
  // The component reuses dsh-desktop-control's agent script over SSH, so it is
  // only available while that plugin is installed AND enabled. `remoteDesktop`
  // is read at load time: turning the component off changes registration.
  remoteDesktop: z.boolean().default(true),
  // Optional explicit path to the dsh-desktop-control package, for an install
  // layout the profile scan cannot see. Empty = auto-detect from the live profile.
  remoteDesktopControlDir: z.string().default(''),
  // Per-operation timeout of one remote desktop call (agent startup + task).
  remoteDesktopTimeoutMs: z.number().step(1000).min(5000).max(300000).default(60000).volatile(),
  // Default screenshot width for `ssh_desktop_screen action="screenshot"`; 0 keeps
  // the capture at physical-pixel size (then image pixels = click coordinates).
  remoteDesktopScreenshotMaxWidth: z.number().step(1).min(0).max(8192).default(1600).volatile(),
  // Ask the remote agent to flash its "dsh is operating this desktop" indicator.
  // Off by default: a one-shot run would flash it for every action, and it also
  // registers a global panic hotkey in the remote user's session.
  remoteDesktopIndicator: z.boolean().default(false),
});

/**
 * Read one option from a config value that may be a volatile reference.
 *
 * A `.volatile()` field is resolved by the loader into a live reference with a
 * `.get()`; a field that has a default arrives as plain data. Both shapes are
 * accepted so the plugin keeps working across that boundary.
 *
 * @param {unknown} config - the row config.
 * @param {string} key - the field name.
 * @param {any} fallback - value to use when unset.
 * @returns {any} the resolved value.
 */
export function readOption(config, key, fallback) {
  const value = config === null || config === undefined ? undefined : /** @type {any} */ (config)[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'object' && typeof value.get === 'function') {
    const live = value.get();
    return live === undefined || live === null ? fallback : live;
  }
  return value;
}

/**
 * Build an on-demand gate: one tool group stays out of the model's tool table
 * until **its own** skill has been loaded.
 *
 * Three sources all count as "activated":
 *  1. the model loaded `skillName` with the `skill` tool (observed via `tools/result`);
 *  2. the user invoked `/<skill-name>` (a `skill-invocation` user message);
 *  3. the session's request header already declares one of these tools — resume/fork
 *     drops the in-memory mark, and the header is what the model was actually shown.
 *
 * **fail-open**: when the agent cannot see a `skill` tool at all (minimal mode),
 * the tools stay registered — that mode has no way to load the skill, so gating
 * would hide them forever. The test is `ctx.tools.get('skill', agent)` (the agent's
 * own visible set), *not* `ctx.get('skills')`: in the web composition the skills
 * service lives in the preset scope and a host-plane plugin cannot see it, which
 * would make the gate fail open permanently (i.e. no gating at all).
 *
 * `available` is an extra condition for a group with a runtime prerequisite (the
 * remote desktop component needs `dsh-desktop-control` enabled). It is evaluated
 * on every step, so disabling the prerequisite from the plugins page hides the
 * group immediately instead of at the next dsh restart.
 *
 * @param {any} ctx - the plugin context.
 * @param {{
 *   skillName: string,
 *   toolNames: string[],
 *   enabled: boolean,
 *   available?: () => boolean,
 * }} spec - the group's identity and switches.
 * @returns {((context: { agent?: any }) => boolean) | undefined} the `when` predicate.
 */
function createSkillGate(ctx, spec) {
  const { skillName, toolNames, enabled, available } = spec;
  if (!enabled) return undefined;

  /** Agents that already loaded this group's skill. */
  const marked = new WeakSet();

  ctx.on?.('tools/result', (exec, result) => {
    if (exec?.agent === undefined || exec.name !== 'skill' || result?.isError === true) return;
    const args = exec.arguments;
    if (args !== null && typeof args === 'object' && args.name === skillName) marked.add(exec.agent);
  });

  ctx.on?.('session/event', (session, event) => {
    if (event?.type !== 'user/message') return;
    const source = event.data?.source;
    if (source?.kind !== 'skill-invocation' || source.name !== skillName) return;
    const agent = ctx.get?.('agents')?.get?.(session?.id);
    if (agent?.session === session) marked.add(agent);
  });

  ctx.on?.('agent/disposed', ({ agent }) => marked.delete(agent));

  return ({ agent }) => {
    if (available !== undefined && available() !== true) return false;
    if (agent === undefined) return true;
    // No skill loader in this mode → do not gate (keep the tools registered).
    if (ctx.tools?.get?.('skill', agent) === undefined) return true;
    if (marked.has(agent)) return true;
    try {
      return agent.session?.requestHeader?.()?.tools?.some((tool) => toolNames.includes(tool.name)) === true;
    } catch {
      // A disposed session cannot answer; treat it as "not activated" rather than
      // throwing inside the registry's per-step predicate.
      return false;
    }
  };
}

/**
 * Backwards-compatible wrapper for the `ssh-remote` group.
 *
 * @param {any} ctx - the plugin context.
 * @param {string[]} toolNames - the six `ssh_*` tool names.
 * @param {boolean} enabled - config switch; `false` returns undefined = always on.
 * @returns {((context: { agent?: any }) => boolean) | undefined} the `when` predicate.
 */
function createToolGate(ctx, toolNames, enabled) {
  return createSkillGate(ctx, { skillName: SKILL_NAME, toolNames, enabled });
}

/**
 * Register the plugin.
 *
 * @param {any} ctx - the Cordis plugin context.
 * @param {unknown} [config] - the Loader row's `config` block.
 * @returns {void}
 */
export function apply(ctx, config) {
  const dshHome = resolveDshHome();

  /**
   * Resolved options, read fresh on every call: a settings-page edit must reach
   * the very next tool call without a restart.
   *
   * @returns {{ defaultHost: string, maxOutputBytes: number, connectTimeoutMs: number }} options.
   */
  const options = () => ({
    defaultHost: String(readOption(config, 'defaultHost', '')),
    maxOutputBytes: Number(readOption(config, 'maxOutputBytes', 65536)),
    connectTimeoutMs: Number(readOption(config, 'connectTimeoutMs', 15000)),
    hostKeyPolicy: String(readOption(config, 'hostKeyPolicy', 'accept-new')),
    knownHostsFile: String(readOption(config, 'knownHostsFile', '')),
    // 0.6.0：本机下载依赖用的 Python（留空 = 自动探测，实测 PATH 里的 python.exe 可能只是商店占位符）。
    localPython: String(readOption(config, 'localPython', '')),
    // 0.5.0：本机下载后端 / 系统代理 / 回退阈值（PyPI 实测：直连 156 KB/s、走系统代理 903 KB/s）。
    downloadBackend: String(readOption(config, 'downloadBackend', 'auto')),
    systemProxy: readOption(config, 'systemProxy', true) !== false,
    proxyUrl: String(readOption(config, 'proxyUrl', '')),
    localRelayFloorKBps: Number(readOption(config, 'localRelayFloorKBps', 256)),
    // 0.4.0：连接级重试与熔断（现场：40 分钟内 19 次握手超时、6 次通道失败反复空转）。
    retries: Number(readOption(config, 'retries', 1)),
    retryBackoffMs: Number(readOption(config, 'retryBackoffMs', 400)),
    connectFailureThreshold: Number(readOption(config, 'connectFailureThreshold', 3)),
    connectCooldownMs: Number(readOption(config, 'connectCooldownMs', 60000)),
    // 0.8.0：标星/失效清理（0 = 关闭对应行为）。volatile，改设置无需重启。
    staleCheckHours: Number(readOption(config, 'staleCheckHours', 6)),
    staleDeleteDays: Number(readOption(config, 'staleDeleteDays', 30)),
    preferLocalRelay: readOption(config, 'preferLocalRelay', true) !== false,
  });

  const service = createSshService({ ctx, dshHome, options });
  const definitions = buildTools(ctx, { service, options });

  // 0.8.0：未标星服务器的健康探测与失效清理。一轮只探测未标星的服务器；标星的既不被
  // 探测也不会被自动删除。定时器 unref、插件卸载即清除，首轮延迟一分钟（不拖慢启动）。
  ctx.effect(
    () => startStaleWatcher({ service, options, logger: ctx.logger, startupDelayMs: 60_000 }),
    'dsh-ssh: stale-server watcher',
  );

  // On-demand gate: the six tools do not enter the model's tool table until the
  // `ssh-remote` skill is loaded (saves ~20 000 characters of schema per request).
  // `onDemand: false`, or a mode whose agents cannot see a `skill` tool, makes the
  // predicate constant-true — the old always-on behaviour.
  const gate = createToolGate(ctx, definitions.map((definition) => definition.name), readOption(config, 'onDemand', true) !== false);

  for (const definition of definitions) {
    const leased = withConnectionLease(definition, service);
    ctx.effect(
      () => ctx.tools.register(leased, gate === undefined ? {} : { when: gate }),
      `dsh-ssh: tool ${definition.name}`,
    );
  }

  // The manual for those tools — and the trigger that makes them appear. The
  // `skills` service is optional: without it the agents have no `skill` tool, the
  // gate above fails open, and the tools simply stay registered without a manual.
  ctx.inject(['skills'], (scoped) => {
    scoped.effect(() => scoped.skills.register(SKILL_DEFINITION), 'dsh-ssh: skill ssh-remote');
  });

  // ── Remote Windows desktop component (1.4.0) ───────────────────────────────
  // Reuses dsh-desktop-control's agent script over SSH instead of shipping a
  // second desktop implementation. The package is located once at load time; the
  // "is it enabled" half is re-asked on every gate evaluation, so disabling the
  // prerequisite in the plugins page hides this group immediately.
  let remoteDesktopSummary = 'disabled';
  if (readOption(config, 'remoteDesktop', true) !== false) {
    const located = locateDesktopControl({
      dshHome,
      override: String(readOption(config, 'remoteDesktopControlDir', '')),
    });
    if (located.found !== true) {
      remoteDesktopSummary = `inactive (${located.notes.join('; ')})`;
      ctx.logger?.info?.(`dsh-ssh: remote desktop component inactive — ${located.notes.join('; ')}`);
    } else {
      for (const note of located.notes) ctx.logger?.warn?.(`dsh-ssh: remote desktop: ${note}`);
      const remoteOptions = () => ({
        timeoutMs: Number(readOption(config, 'remoteDesktopTimeoutMs', 60000)),
        screenshotMaxWidth: Number(readOption(config, 'remoteDesktopScreenshotMaxWidth', 1600)),
        indicator: readOption(config, 'remoteDesktopIndicator', false) === true,
      });
      const remote = createRemoteDesktop({
        ctx,
        service,
        locator: located,
        options: remoteOptions,
        logger: ctx.logger ?? null,
      });
      const remoteTools = buildRemoteDesktopTools({ service, remote, options: remoteOptions });
      const remoteGate = createSkillGate(ctx, {
        skillName: REMOTE_DESKTOP_SKILL_NAME,
        toolNames: remoteTools.map((definition) => definition.name),
        enabled: true,
        available: () => desktopControlRegistered(ctx),
      });
      for (const definition of remoteTools) {
        const leased = withConnectionLease(definition, service);
        ctx.effect(
          () => ctx.tools.register(leased, remoteGate === undefined ? {} : { when: remoteGate }),
          `dsh-ssh: tool ${definition.name}`,
        );
      }
      ctx.inject(['skills'], (scoped) => {
        scoped.effect(() => scoped.skills.register(REMOTE_DESKTOP_SKILL_DEFINITION), 'dsh-ssh: skill ssh-remote-desktop');
      });
      remoteDesktopSummary = `${remoteTools.length} tools via skill "${REMOTE_DESKTOP_SKILL_NAME}" (dsh-desktop-control ${located.version}${located.missingOps.length === 0 ? '' : `, missing ops: ${located.missingOps.join(',')}`})`;
      ctx.logger?.info?.(`dsh-ssh: remote desktop component ready — ${remoteDesktopSummary} at ${located.packageDir}`);
    }
  }

  // Pooled sockets must not outlive the plugin: a disable/enable cycle (the
  // documented way to hot-apply a patch change) would otherwise leak one sshd
  // session per reload.
  ctx.effect(() => () => void service.pool.closeAll(), 'dsh-ssh: close pooled connections');

  // The settings page's channel. Optional services inside `mountRpc`.
  mountRpc(ctx, {
    handlers: {
      'plugin.status': async () => ({
        version: BUILD,
        dshHome,
        storeFile: service.storeFile,
        secretStore: service.secrets.kind,
        serverCount: (await service.listServers()).length,
      }),
      'profiles.list': async () => ({ profiles: await service.listServers() }),
      'profiles.get': async (payload) => ({ profile: await service.getServer(String(payload.name ?? '')) }),
      'profiles.add': async (payload) => ({ profile: await service.addServer(payload) }),
      'profiles.update': async (payload) => ({ profile: await service.updateServer(payload) }),
      'profiles.remove': async (payload) => ({ result: await service.removeServer(String(payload.name ?? '')) }),
      'profiles.password': async (payload) => ({ profile: await service.setPassword(String(payload.name ?? ''), String(payload.password ?? '')) }),
      'profiles.passphrase': async (payload) => ({ profile: await service.setPassphrase(String(payload.name ?? ''), String(payload.passphrase ?? '')) }),
      'profiles.star': async (payload) => ({ profile: await service.starServer(String(payload.name ?? ''), payload.starred !== false) }),
      'profiles.pin': async (payload) => ({ profile: await service.pinServer(String(payload.name ?? ''), payload.pinned !== false) }),
      'profiles.move': async (payload) => ({ result: await service.moveServer(String(payload.name ?? ''), String(payload.direction ?? '')) }),
      'profiles.test': async (payload) => ({ test: await service.testServer(String(payload.name ?? '')) }),
    },
  });

  // Turn off the auto-generated settings form: the client half draws its own page
  // (a server list the auto form cannot express), and two pages for one namespace
  // would be confusing. `auto: false` only disables presentation — the namespace
  // stays readable/writable.
  ctx.inject(['settings'], (scoped) => {
    scoped.effect(() => scoped.settings.configure({ auto: false }, /** @type {any} */ (ctx).fiber), 'dsh-ssh: settings presentation policy');
  });

  ctx.logger?.info?.(
    `dsh-ssh: ready (${definitions.length} tools ${gate === undefined ? 'always-on' : `on-demand via skill "${SKILL_NAME}"`}, `
    + `remote desktop: ${remoteDesktopSummary}, dshHome=${dshHome}, secretStore=${service.secrets.kind}, build=${BUILD})`,
  );
}
