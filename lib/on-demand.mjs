/**
 * 按需工具层（0.3.0-rc.1 起）—— `ctx.tools.register(def, { when })` 的替代实现。
 *
 * ## 为什么改（运行时事实）
 *
 * DSH 0.3.0-rc.1 的 `tool-registry-roots` 升级指南移除了工具级门控：
 * `register(tool, { when })`、`resolve()`、`executable()`、`definitions()`、`schemas()` 全部删除。
 * 新模型是「提供方为每个 Agent 增量提供工具」：把一组工具放进一个
 * `AgentToolRegistry`，用 `ctx.tools.include(registry)` 挂成一层，再在
 * `agent/created` / 条件事件里 `registry.set(agent, names)` 指定该 Agent 能看到哪些。
 *
 * 官方实现 `AgentToolRegistry` 在 `@deepseek-ai/dsh-tools/pipeline` 里，但**第三方插件
 * 解析不到 `@deepseek-ai/*`**（profile 的模块解析表是 app.asar 启动快照）。好在
 * `ctx.tools.include()` 只要求 `Pick<ToolRegistry, 'get' | 'getAll'>`，所以本模块用鸭子类型
 * 实现同样语义：内部 `WeakMap<agent, Set<name>>` + 静态工具表。
 *
 * ## 为什么判定必须发生在事件里，而不是 get()/getAll() 里
 *
 * 运行时 `ToolsService.callRoot()` 明确拒绝「根注册表或其 include 的注册表在读期间回调
 * `ctx.tools`」：
 *
 *   `a root tool registry must not include or read ctx.tools`
 *
 * 而 fail-open 判据（该 Agent 有没有 `skill` 工具）与 resume 兜底（读请求头）都只能通过
 * `ctx.tools.get('skill', agent)` / `agent.session` 求值。于是这些判定只在**事件回调**里
 * 执行一次，结果写进 WeakMap；`get()` / `getAll()` 只读 WeakMap —— 这也正是官方
 * `AgentToolRegistry.set(agent, names)` 的形状。
 *
 * ## 语义（与旧 `when` 一一对应）
 *
 * 旧 `when({ agent })` 每一步求值一次；新模型在**事件**上重算并写回：
 *
 * | 触发 | 作用 |
 * |---|---|
 * | `agent/created` | 新 Agent 的初始可见集（含 resume/fork 的请求头兜底、fail-open） |
 * | `tools/result`（`skill` 成功加载本插件 skill） | 放行该 Agent |
 * | `session/event`（`user/message` 且 `source.kind === 'skill-invocation'`） | 斜杠调用放行 |
 * | `session/event`（`agent-preset/selected`） | 切模式后重算（新 scope 的 skill 可见性可能不同） |
 * | `tools/change` | 运行时注册表变化后重算（仅当声明了 `available()`） |
 * | 加载时的 `agents.list()` | 已有 Agent 的初始可见集 |
 *
 * **fail-open 保持不变**：该 Agent 看不到 `skill` 工具（minimal 等模式没有加载入口）时，
 * 视为常驻、直接给全量工具；`onDemand: false` 时不走本层，直接注册进根注册表。
 *
 * @module dsh-ssh/lib/on-demand
 */

/**
 * 造一个「按 Agent 可见」的工具层。
 *
 * @param {object} ctx Cordis 上下文（需要 `tools.include`、`on`、可选的 `agents`）。
 * @param {object} options 配置。
 * @param {string} options.skillName 本插件 skill 名。
 * @param {Array<{ name: string }>} options.tools 工具定义（`defineTool` 的产物）。
 * @param {() => boolean} [options.available] 额外的运行时前置条件（可选）：
 *   返回 false 时该组工具对所有 Agent 隐藏（例如依赖的另一个插件被停用）。
 * @returns {{
 *   view: { get(name: string, scope?: object): object | undefined, getAll(scope?: object): object[] },
 *   allowed: (agent?: object) => string[],
 *   show: (agent?: object) => void,
 *   dispose: () => void,
 * }}
 *   `view` 交给 `ctx.tools.include()`；`allowed`/`show` 供测试与手动触发。
 */
export function createAgentToolView(ctx, { skillName, tools, available }) {
  /** 工具名 → 定义。 */
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  /** 全部工具名（顺序与注册顺序一致）。 */
  const allNames = tools.map((tool) => tool.name);
  /** agent → 可见工具名集合（WeakMap：agent 被回收后自动清理）。 */
  const added = new WeakMap();
  /** 已通过 skill / 斜杠调用激活的 agent。 */
  const marked = new WeakSet();
  /** 事件退订器。 */
  const disposers = [];

  /**
   * 该 Agent 是否还能看见 `skill` 工具（fail-open 判据）。
   *
   * 必须按 Agent 查（`ctx.tools.get('skill', agent)`），不能用宿主平面的
   * `ctx.get('skills')`：skill 服务在 preset scope 里，宿主平面看不到。
   */
  const hasSkillTool = (agent) => {
    try {
      return ctx.tools?.get?.('skill', agent) !== undefined;
    } catch {
      return false;
    }
  };

  /** resume / fork 兜底：历史请求头里已经声明过本插件工具。 */
  const headerDeclares = (agent) => {
    try {
      const declared = agent?.session?.requestHeader?.()?.tools;
      return Array.isArray(declared) && declared.some((tool) => allNames.includes(tool?.name));
    } catch {
      return false;
    }
  };

  /** 运行时前置条件（缺省恒真；抛错按不满足处理，绝不冒泡进事件链）。 */
  const isAvailable = () => {
    if (available === undefined) return true;
    try {
      return available() === true;
    } catch {
      return false;
    }
  };

  /**
   * 算该 Agent 当前应看到的工具名。
   *
   * 未指定 agent（catalog / 未绑定调用的语义）时给全量，与官方 `AgentToolRegistry` 一致。
   */
  const allowed = (agent) => {
    if (agent === undefined) return allNames.slice();
    if (!isAvailable()) return [];
    if (!hasSkillTool(agent)) return allNames.slice(); // fail-open：没有 skill 入口的模式保持常驻
    if (marked.has(agent)) return allNames.slice();
    if (headerDeclares(agent)) return allNames.slice();
    return [];
  };

  /** 把判定结果写进该 Agent 的可见集。 */
  const show = (agent) => {
    if (agent === undefined) return;
    added.set(agent, new Set(allowed(agent)));
  };

  /** 重算每个活 Agent 的可见集（加载时 / 注册表变化后）。 */
  const refreshAll = () => {
    try {
      for (const agent of ctx.get?.('agents')?.list?.() ?? []) show(agent);
    } catch {
      // agents 服务缺失：没有已存在的 Agent 需要初始化。
    }
  };

  /** 订阅事件并收集退订器（mock ctx 可能没有 `on`）。 */
  const subscribe = (event, handler) => {
    if (typeof ctx.on !== 'function') return;
    const off = ctx.on(event, handler);
    if (typeof off === 'function') disposers.push(off);
  };

  subscribe('agent/created', ({ agent } = {}) => show(agent));

  subscribe('tools/result', (exec, result) => {
    if (exec?.agent === undefined || exec.name !== 'skill' || result?.isError === true) return;
    if (exec.arguments?.name !== skillName) return;
    marked.add(exec.agent);
    show(exec.agent);
  });

  subscribe('session/event', (session, event) => {
    if (event?.type === 'agent-preset/selected') {
      // 切模式会换 scope：skill 工具的可见性随之变化，旧判定必须作废重算。
      let switched;
      try {
        switched = ctx.get?.('agents')?.get?.(session?.id);
      } catch {
        switched = undefined;
      }
      if (switched !== undefined) show(switched);
      return;
    }
    if (event?.type !== 'user/message') return;
    const source = event.data?.source;
    if (source?.kind !== 'skill-invocation' || source.name !== skillName) return;
    let agent;
    try {
      agent = ctx.get?.('agents')?.get?.(session?.id);
    } catch {
      agent = undefined;
    }
    if (agent !== undefined && agent?.session === session) {
      marked.add(agent);
      show(agent);
    }
  });

  subscribe('agent/disposed', ({ agent } = {}) => {
    if (agent === undefined) return;
    marked.delete(agent);
    added.delete(agent);
  });

  if (available !== undefined) {
    // 前置条件来自别的插件的注册表：只有它会随注册表变化，才需要全量重算。
    subscribe('tools/change', () => refreshAll());
  }

  // 插件加载前就存在的 Agent（session resume、模式切换）也要有初始可见集。
  refreshAll();

  return {
    view: {
      get(name, scope) {
        if (scope !== undefined && added.get(scope)?.has(name) !== true) return undefined;
        return byName.get(name);
      },
      getAll(scope) {
        const all = [...byName.values()];
        if (scope === undefined) return all;
        const names = added.get(scope);
        return names === undefined ? [] : all.filter((tool) => names.has(tool.name));
      },
    },
    allowed,
    show,
    dispose() {
      for (const off of disposers.splice(0)) {
        try {
          off();
        } catch {
          // 退订失败不影响卸载。
        }
      }
    },
  };
}
