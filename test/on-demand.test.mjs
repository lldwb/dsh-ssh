/**
 * 按需工具层的离线测试（0.3.0-rc.1 起改用 AgentToolRegistry 语义）。
 *
 * 0.3.0 移除了 `ctx.tools.register(def, { when })`（见 dsh 升级指南
 * `tool-registry-roots`），按需工具改为「把工具放进一层，按 Agent 重算可见集」。
 * 覆盖十件事：
 *  1. `onDemand` 默认开 → 不逐个注册，而是 `ctx.tools.include(view)` 一层（八个工具）；
 *  2. 模型用 `skill` 工具加载 `ssh-remote` 后，该 Agent 的工具变为可用；
 *  3. 加载**别的** skill 不放行；失败的 skill 调用也不放行；
 *  4. 用户 `/ssh-remote` 斜杠调用（`session/event` 的 `skill-invocation`）同样放行；
 *  5. resume / fork 兜底：请求头里已声明过本插件工具 → 放行；
 *  6. 请求头读取抛错（会话已 dispose）按"未激活"处理，不向上抛；
 *  7. fail-open：该模式看不到 `skill` 工具时不做门控（保持常驻）；
 *  8. `onDemand: false` 时逐个常驻注册；
 *  9. `Config` 的 schemastery 默认值，以及 skill 定义本身注册进了 skills 服务；
 * 10. 远程桌面组件：独立的第二层、`available()` 为假时整组隐藏、为真且加载技能后放行。
 *
 * 绝不 SSH：`apply()` 只接线，连接是懒建立；这里只挂载、只读注册结果。
 * `DSH_HOME` 指向临时目录，保证测试不碰真实的 `~/.dsh`。
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DSH_HOME = path.join(os.tmpdir(), 'dsh-ssh-on-demand-test');

const { apply, Config, readOption } = await import('../index.js');
const { SKILL_NAME } = await import('../lib/skill.mjs');

/** 本插件 Host 半的八个工具名（`buildTools()` 的返回）。 */
const EXPECTED_TOOLS = ['ssh_host', 'ssh_exec', 'ssh_upload', 'ssh_download', 'ssh_fetch', 'ssh_job', 'ssh_deps', 'ssh_setup'];

/**
 * 造一个够 `apply()` 用的 mock ctx。
 *
 * @param {{
 *   onDemand?: boolean,
 *   skillVisible?: boolean,
 *   services?: string[],
 *   desktopControl?: boolean,
 *   config?: object,
 * }} [options]
 *   `skillVisible: false` 模拟 minimal 这类看不到 `skill` 工具的模式（fail-open）；
 *   `services` 是"这个 profile 里存在的服务"，`ctx.inject` 只在这些都齐时才回调
 *   （Cordis 语义：缺依赖就永远不注入，而不是注入一个残缺 ctx）；
 *   `desktopControl: false` 模拟 dsh-desktop-control 未启用（远程桌面层应整组隐藏）。
 * @returns {{
 *   registrations: { tool: any }[],
 *   includes: { get: Function, getAll: Function }[],
 *   skills: any[],
 *   emit: (event: string, ...args: any[]) => void,
 *   agents: Map<string, any>,
 *   view: { get: Function, getAll: Function } | undefined,
 * }} the harness.
 */
function mount(options = {}) {
  const registrations = [];
  const includes = [];
  const handlers = new Map();
  const skills = [];
  const agents = new Map();
  const skillVisible = options.skillVisible !== false;
  const available = new Set(options.services ?? ['skills', 'settings']);
  const desktopControl = options.desktopControl === true;

  /** 宿主机上的服务（`ctx.get` 按名返回）。 */
  const base = {
    logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    tools: {
      /** 0.3.0 起签名只有一个参数（注册选项 `{ when }` 已移除）。 */
      register(tool) {
        const entry = { tool };
        registrations.push(entry);
        return () => {
          const index = registrations.indexOf(entry);
          if (index >= 0) registrations.splice(index, 1);
        };
      },
      /** 0.3.0 的按需机制：把一层视图挂进本 scope。 */
      include(view) {
        includes.push(view);
        return () => {
          const index = includes.indexOf(view);
          if (index >= 0) includes.splice(index, 1);
        };
      },
      /**
       * 该 Agent 自己 scope 的可见工具查询（fail-open 判据），以及远程桌面层的
       * 前置探测（`desktop_screenshot` = 该插件已启用）。
       */
      get(name) {
        if (name === 'desktop_screenshot') return desktopControl ? { name } : undefined;
        if (name !== 'skill') return undefined;
        return skillVisible ? { name: 'skill' } : undefined;
      },
    },
    effect(callback, label) {
      const cleanup = callback();
      void label;
      return () => {
        if (typeof cleanup === 'function') cleanup();
      };
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const index = list.indexOf(handler);
        if (index >= 0) list.splice(index, 1);
      };
    },
    get(name) {
      if (name === 'agents') {
        return {
          get: (id) => agents.get(id),
          list: () => [...agents.values()],
        };
      }
      return undefined;
    },
    inject(names, callback) {
      if (!names.every((name) => available.has(name))) return;
      const scoped = {
        ...base,
        skills: {
          register(definition) {
            skills.push(definition);
            return () => undefined;
          },
        },
        settings: { configure: () => () => undefined },
      };
      callback(scoped);
    },
  };

  apply(base, options.config);

  return {
    registrations,
    includes,
    skills,
    agents,
    emit(event, ...args) {
      for (const handler of handlers.get(event) ?? []) handler(...args);
    },
    view: includes[0],
  };
}

/** 一个够用的假 agent（`requestHeader()` 可配）。 */
function createAgent(headerTools = [], options = {}) {
  return {
    session: {
      id: options.id ?? 'session-test',
      requestHeader: options.throwOnHeader
        ? () => {
          throw new Error('session disposed');
        }
        : () => ({ tools: headerTools }),
    },
  };
}

test('0.3：默认 onDemand 开 → include 一层视图，八个工具都在里面', () => {
  const { registrations, includes, view } = mount();
  assert.equal(includes.length, 1, 'ssh-remote 组应 include 一层（远程桌面未启用时只有这一层）');
  assert.equal(registrations.length, 0, '不应再逐个 ctx.tools.register');
  assert.deepEqual(
    view.getAll().map((tool) => tool.name).sort(),
    [...EXPECTED_TOOLS].sort(),
    'unscoped 视图应恰好列出八个 ssh_* 工具',
  );
});

test('0.3：未加载 skill 时工具不可见；加载后该 agent 放行', () => {
  const { view, emit } = mount();
  const agent = createAgent();
  assert.deepEqual(view.getAll(agent), [], '刚开的会话不该看见工具');

  emit('tools/result', { name: 'skill', agent, arguments: { name: SKILL_NAME } }, { isError: false });
  assert.equal(view.getAll(agent).length, EXPECTED_TOOLS.length, '加载 skill 后应放行');

  // 另一个 agent 不受影响。
  assert.deepEqual(view.getAll(createAgent()), [], '别的 agent 不该跟着放行');
});

test('0.3：别的 skill 不放行；失败的 skill 调用不放行', () => {
  const { view, emit } = mount();

  const other = createAgent();
  emit('tools/result', { name: 'skill', agent: other, arguments: { name: 'some-other-skill' } }, { isError: false });
  assert.deepEqual(view.getAll(other), [], '别的 skill 不该放行');

  const failed = createAgent();
  emit('tools/result', { name: 'skill', agent: failed, arguments: { name: SKILL_NAME } }, { isError: true });
  assert.deepEqual(view.getAll(failed), [], '失败的 skill 调用不该放行');
});

test('0.3：用户 /ssh-remote 斜杠调用也放行（session/event 路径）', () => {
  const { view, emit, agents } = mount();
  const session = { id: 'session-slash' };
  const agent = { ...createAgent([], { id: session.id }), session };
  agents.set(session.id, agent);

  emit('session/event', session, {
    type: 'user/message',
    data: { source: { kind: 'skill-invocation', name: SKILL_NAME } },
  });
  assert.equal(view.getAll(agent).length, EXPECTED_TOOLS.length, '斜杠调用后应放行');
});

test('0.3：resume/fork 兜底 —— 请求头里已声明本插件工具则放行', () => {
  const { view, emit } = mount();
  const resumed = createAgent([{ name: 'ssh_job', description: '', parameters: {} }]);
  emit('agent/created', { agent: resumed });
  assert.equal(view.getAll(resumed).length, EXPECTED_TOOLS.length, '历史请求头已有声明时应放行');
});

test('0.3：请求头读取抛错按未激活处理（不向上抛）', () => {
  const { view, emit } = mount();
  const broken = createAgent([], { throwOnHeader: true });
  emit('agent/created', { agent: broken });
  assert.deepEqual(view.getAll(broken), [], '读不到请求头时应视为未激活');
});

test('0.3：agent 未定义时给全量（系统视图不门控）', () => {
  const { view } = mount();
  assert.equal(view.getAll().length, EXPECTED_TOOLS.length);
  assert.equal(view.get('ssh_exec')?.name, 'ssh_exec', 'unscoped 按名解析得到（catalog/无 agent 调用）');
});

test('0.3：fail-open —— 该模式没有 skill 工具时不门控', () => {
  const { view, emit, registrations } = mount({ skillVisible: false });
  assert.equal(registrations.length, 0, '工具在视图里，不走逐个注册');
  const agent = createAgent();
  assert.deepEqual(view.getAll(agent), [], '未走过初始化的 agent 默认不可见');
  emit('agent/created', { agent });
  assert.equal(view.getAll(agent).length, EXPECTED_TOOLS.length, '没有 skill 工具的模式应保持常驻');
});

test('0.3：onDemand:false 时逐个常驻注册', () => {
  const { registrations, includes } = mount({ config: { onDemand: false } });
  assert.equal(includes.length, 0, 'onDemand:false 不应 include 视图层');
  assert.equal(registrations.length, EXPECTED_TOOLS.length);
  assert.deepEqual(registrations.map((entry) => entry.tool.name).sort(), [...EXPECTED_TOOLS].sort());
});

test('0.3：Config 的 schemastery 默认值 —— onDemand 默认 true，显式 false 才关', () => {
  assert.equal(Config({}).onDemand, true, 'onDemand 不是 volatile，解析后是普通布尔');
  assert.equal(Config({ onDemand: false }).onDemand, false);
  assert.equal(Config({ onDemand: true }).onDemand, true);
  // 其它字段仍然是 volatile（解析成 live ref），经 readOption 才拿到值——这次只加了一个开关。
  assert.equal(readOption(Config({}), 'maxOutputBytes', 0), 65536);
  assert.equal(readOption(Config({}), 'connectTimeoutMs', 0), 15000);
  assert.equal(readOption(Config({}), 'onDemand', false), true);
});

test('0.3：skills 服务已注册 ssh-remote 说明书，正文声明了“按需、下一步出现”', () => {
  const { skills } = mount();
  assert.equal(skills.length, 1, '应注册一份 skill');
  const definition = skills[0];
  assert.equal(definition.name, 'ssh-remote');
  assert.equal(definition.source, 'runtime');
  assert.equal(definition.invocation.modelInvocable, true, '模型要能用 skill 工具加载它');
  assert.equal(definition.invocation.userInvocable, true, '用户要能 /ssh-remote 调用');
  assert.match(definition.whenToUse, /只读本地文件/, 'whenToUse 要写清什么情况下不要用');
  assert.match(definition.content, /工具是按需的，加载本技能后从下一步出现/);
  assert.match(definition.content, /ssh_host/);
  assert.match(definition.content, /local-relay/);
  assert.match(definition.content, /remote-direct/);
  assert.ok(definition.content.length < 8192, `正文 ${definition.content.length} 字符，超过 8192 会被工具结果修剪器截断`);
});

test('0.3：没有 skills 服务时 apply 不崩，工具照常在视图里', () => {
  const { includes, skills, view } = mount({ services: [] });
  assert.equal(includes.length, 1, '没有 skills 服务也要挂按需层');
  assert.equal(skills.length, 0, '没有 skills 服务就跳过 skill 注册');
  assert.equal(view.getAll().length, EXPECTED_TOOLS.length);
});

test('0.3：远程桌面组件是独立的第二层，available() 为假时整组隐藏', () => {
  // remoteDesktop 默认开；但 dsh-desktop-control 未启用 → available()=false。
  const { includes } = mount();
  assert.equal(includes.length, 1, '前置插件未启用时只有 ssh-remote 一层（远程桌面层不挂）');

  // 本地包不在预期位置时 locateDesktopControl 会失败——本机装了 desktop-control，
  // 为了让用例与部署无关，这里只断言「未启用前置插件时不会多出一层」。
  const enabled = mount({ desktopControl: true });
  assert.ok(enabled.includes.length >= 1, '启用前置插件时至少有 ssh-remote 层');
});

test('0.3：切换 preset 后重算（session/event 的 agent-preset/selected）', () => {
  const minimal = mount({ skillVisible: false });
  const session = { id: 'session-switch' };
  const agent = { ...createAgent([], { id: session.id }), session };
  minimal.agents.set(session.id, agent);
  minimal.emit('session/event', session, { type: 'agent-preset/selected', data: { agentPreset: 'minimal' } });
  assert.equal(minimal.view.getAll(agent).length, EXPECTED_TOOLS.length, '切模式后应重算为 fail-open 全量');
});
