# 更新日志

本插件的版本号是 `package.json` 的 `version`；`index.js` 的 `BUILD` 是构建戳（设置页「状态」里显示），随代码改动更新。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/0.0.1/)，版本号遵循 `dsh-plugin-devkit` `conventions.md` §2 的档位编码（补丁 / 功能改造 / 整体变化）。

## 0.8.3 — 2026-12-13

### 适配 DSH 0.3.0-rc.1：按需门控改用 AgentToolRegistry 语义

- DSH 0.3.0 的 `tool-registry-roots` 升级移除了 `ctx.tools.register(def, { when })`
  （以及 `resolve()` / `executable()` / `definitions()` / `schemas()`）：
  - 新增 `lib/on-demand.mjs`：鸭子类型实现 `get()` / `getAll(scope)` 的「按 Agent 可见」层
    （`ctx.tools.include(view)` 挂一层），在 `agent/created`、`tools/result`（skill 加载）、
    `session/event`（斜杠调用 / 切换 preset）上重算并写回该 Agent 的可见集；
    不 import `@deepseek-ai/*`（第三方插件解析不到）。
  - 判定只在**事件回调**里求值：运行时 `ToolsService.callRoot()` 禁止根注册表（及其 include 的
    注册表）在读期间回调 `ctx.tools`，所以 fail-open 判据必须提前算好缓存。
  - 两个工具组各挂一层：`ssh-remote`（八个 `ssh_*`）与 `ssh-remote-desktop`（两个远程桌面工具，
    额外要求 `dsh-desktop-control` 已启用）。前置插件停用后由 `tools/change` 触发重算并整组隐藏，
    不再依赖「每一步重新求值」。
  - 语义与旧 `when` 一致：skill 加载 / 斜杠调用 / resume 请求头兜底 → 放行；
    看不到 `skill` 工具的模式 fail-open 常驻；`onDemand: false` 逐个常驻注册。
- 测试同步改写（旧 `when` 断言改为视图可见性断言，不删用例；两组独立性、`available()` 隐藏
  与恢复都有用例）：340 pass。
- README 与 `lib/` 注释改为新机制，不留旧 API 描述。
- 真实 Loader 验证（0.3.0-rc.1 headless 沙箱）：见下方「验证」段落的工具表证据。

## 0.8.2 — 2026-12-07

### 界面：顺序 / 置顶 / 标星改为标题行右侧的图标按钮

上一版把 ↑ / ↓ / 置顶 / ★ 做成文字按钮塞进动作行，既占位置又和「测试连接 / 设置密码 / 编辑服务器 /
删除」抢视线。按常见列表布局改成：

- **标题行右侧**一组紧凑的无边框图标（hover 才有底色）：图钉（置顶，实心品牌色 = 已置顶）、
  ★/☆（标星）、↑ / ↓（组内移动，边界禁用）。图标用单色 SVG（Material push_pin）+ 文本符号，
  不引入彩色 emoji，跟随主题色。
- 动作行恢复为原来的四个按钮，主操作不再被排序控件挤压；置顶行不再额外多一行文字提示，
  状态由实心图钉表达。
- 每个图标都有 `title` / `aria-label`（置顶 / 取消置顶、标星 / 取消标星、上移 / 下移），
  键盘与读屏可用；组边界仍是禁用态，不会跨组移动。

### 验证

- 离线：`node --test` **338 例全绿**（本次只改 client 渲染，Host/档案层未动）。
- UI 沙箱（真实 Loader + 浏览器，逐张截图人工核对）：三台服务器 → 置顶 `nas` 后其图钉变实心品牌色
  且排在最前、其余行图钉为描边灰色 → ★ 标星状态正确 → `nas`（置顶组唯一）与 `mac-mini`（普通组
  最后）的下移按钮为禁用态，`gpu-4090` 可下移且顺序立即变为 `nas / mac-mini / gpu-4090`；
  动作行只剩「测试连接 / 设置密码 / 编辑服务器 / 删除」。

## 0.8.1 — 2026-12-07

### 新增：服务器列表支持上移 / 下移 / 置顶

- 每行新增 **↑ / ↓**（组内移动一位）与 **置顶 / 取消置顶**；置顶的服务器始终排在普通服务器
  前面，组内按保存顺序排列。组边界（第一台置顶的下移、第一台普通的上移等）按钮禁用，跨组只
  通过置顶开关完成，不会「悄悄改变置顶状态」。
- 顺序与置顶持久化在 `servers.json`：`order`（组内位置，移动时整组归一化为 0..n-1）与
  `pinned`。旧档案没有 `order` 时按名字排序，第一次移动后补齐。`ssh_host list` 按同一顺序
  输出（新增 `顶` 列）。
- **行为变化**：列表从「按名字排序」改为「按保存顺序 / 用户排序」——这正是让 ↑/↓ 与置顶有意义
  的前提；`ssh_host list` 的顺序也随之改变。
- 实现：`lib/profiles.mjs` 新增 `sortProfiles` / `nextOrder` / `setPinned` / `moveProfile`，
  `upsertProfile` 给新档案分配递增 order；`lib/service.mjs` 新增 `pinServer` / `moveServer`；
  设置页走 RPC `profiles.pin` / `profiles.move`；`client.js` 增加三个按钮、组内边界禁用与 i18n。

### 验证

- 离线：`node --test` **338 例全绿**。新增排序/置顶/移动测试 7 例：插入顺序、置顶组优先、
  取消置顶追加到普通组末尾、组内交换与归一化、跨组边界不移动、非法方向报错、星级+置顶在
  更新/改名后保留；服务级测试用真实 service + 临时 home 验证列表顺序、边界与落盘。
- UI 沙箱（`devkit_ui_open`，真实 Loader + 浏览器）：添加 alpha/beta/gamma → 点 alpha 的 ↓
  得到 beta/alpha/gamma → gamma 置顶后顺序 gamma/beta/alpha 且显示「已置顶」、前两行 ↑ 禁用
  （置顶组第一 + 普通组第一）→ `servers.json` 落盘 `pinned/order` → 刷新页面顺序保持。

## 0.8.0 — 2026-12-07

### 新增：服务器标星 + 未标星服务器的定期健康检查与失效清理

**需求**：档案列表里给服务器标星；只对未标星的做定期连接检查；未标星服务器连续 n 天连不上就
自动删除，n 可配置。

**规则（README「星标与失效清理」一节有完整表）**：

- 标星持久化在 `servers.json` 的 `starred` 字段（默认 false）。标星的服务器**不参与探测、也不会被
  自动删除**；`ssh_host action="star"`（`starred` 默认 true）与设置页每行的 ★/☆ 都能切换。
- 探测间隔 `staleCheckHours`：默认 **6 小时**，范围 **0–168**，`0` 关闭探测；每轮结束后按当前值
  重新排期，改设置下一轮生效；插件加载 60 秒后跑第一轮。
- 删除阈值 `staleDeleteDays`：默认 **30 天**，范围 **0–365**，`0` = 只记录不删除。
- **n 的起算点**：最近一次成功连接之后的**第一次失败**；任何一次成功都清零，改名/重启不清零
  （健康簿随档案迁移）；**改连接身份**（host/port/user/auth/私钥/密码）或**切换星标**也清零。
- **失败判定**：建立一条已认证的 SSH 连接失败（不可达/超时/DNS/连接重置）；探测不跑远端命令，
  所以「能连上但 shell 坏」不算失败。按**连续失败段**计，单次抖动不删。**本地/配置错误不计入**
  （未存密码、私钥读不到、主机键被拒只记录原因，不推进删除计时）。
- **删除安全**：后台不弹确认；删除前把完整档案追加到 `<DSH_HOME>/dsh-ssh/removed-servers.jsonl`
  （`removedAt` + 原因 + profile，不含密码）；Host 日志记录每轮汇总与每次自动删除；工具
  `list`/`show` 与设置页都展示星标与失效状态。密码不会被删（凭据在凭据库里），按备份重新
  `add` 同名服务器即可复用原密码。
- **数据分离**：健康状态存 `<DSH_HOME>/dsh-ssh/health.json`，不与 `servers.json` 共用文件，
  探测轮次不会覆盖用户刚编辑的档案。

**实现**：`lib/stale.mjs`（健康簿读写 + `recordProbe` / `failureDays` / `isDeleteCandidate` 纯规则）、
`lib/stale-watch.mjs`（单定时器链、unref、dispose、防重叠、异常不外抛）、`lib/service.mjs`
（`starServer` / `staleRound` / 改名与删除时的健康簿迁移 / 删除备份）、`index.js`（两个 Config
字段 + watcher 启动 + `profiles.star` RPC）、`lib/tools.mjs`（`star` 动作、`starred` 参数、列表星列
与失效提示）、`client.js`（★ 按钮、失效提示、两个配置字段与 i18n）。

### 独立审查后修复的误删路径

功能初版完成后由独立审查子代理逐条复现了 4 条会导致**误删**的路径，均已修复并写成回归测试：

1. **本地错误被当成「连不上」**（EXP1）：未存密码 / 私钥读不到 / 主机键被拒也推进 `failureSince`，
   一个从未打开过 socket 的档案 30 天后会被删。现在只把 `isConnectionError`（网络/握手/DNS/重置）
   计入失败；本地问题记录原因但不动计时（`show` 显示「检查未完成」），轮次汇总里单列 `notCounted`。
2. **改 host/端口/用户/认证/私钥/密码不重置失败段**（EXP2）：第 29 天修好 host，第 30 天对新目标
   只有一次失败就被删。现在连接身份变化即清零失败段。
3. **标星/取消标星不重置失败段**（EXP3）：标星 60 天（期间不探测）后取消标星，下一轮立刻按旧记录
   删除。现在任一次星标切换都清零，取消标星后的首次失败重新起算。
4. **同名重加继承残留健康记录**（EXP4）：add 同名档案会沿用旧 `failureSince`，首轮失败即删。现在
   `addServer` 删除该名的残留健康条目。

审查同时确认了两条初版已做对的安全点：删除前先写备份（备份写失败则中止删除）、删除前重读 store
并复查 `starred`。另修复：健康簿损坏时轮次日志会明确告警（且不删除）；`ssh_host list` 文案
「备份到本机 dsh home」。

### 验证

- 离线：`node --test` **327 例全绿**。新增 `test/stale.test.mjs` 20 例覆盖：默认/边界、失败段
  起算与清零、`failureDays`/`isDeleteCandidate` 边界、`0` 关闭两种行为、星标不被探测、
  30 天阈值前后、备份写入、改名保留失败段、watcher 只跑一轮且 dispose 后不再跑，以及审查的
  EXP1–EXP4 四条误删路径回归。
- UI 沙箱（`devkit_ui_open`，真实 Loader + 浏览器）：添加 `one`/`two` → 点 `one` 的 ☆ 变 ★ 且出现
  「已标星」提示、`servers.json` 落盘 `starred: true` → 取消标星恢复 `false` → 两个新配置字段渲染
  默认值 6/30，改成 12/7 保存后 profile patch 落盘 `staleCheckHours: 12`、`staleDeleteDays: 7`。
- 工具链路（headless 沙箱）：`ssh_host add keep` / `add throwaway` / `star keep` / `list` / `show keep`，
  list 出现 `★` 行与「健康检查：每 6 小时…连续连不上 30 天自动删除…标星不检查也不删除」说明，
  show 显示「星标：★ 已标星」「健康：尚未检查」。

## 0.7.2 — 2026-12-07

### 新增：服务器可以改名（设置页「编辑服务器」+ `ssh_host action="update" renameTo`）

**问题**：设置页编辑表单里的「名称」输入框是**只读**的（`disabled`），`ssh_host action="update"` 也
只能改字段、不能改名。但实际使用中名字就是 agent 选服务器的唯一凭据，起错名字后只能删掉重建（还要
重新输密码）。

**现在**：

- 设置页「编辑服务器」时名称**可编辑**；保存走 `profiles.update` 的 `renameTo`，成功后列表刷新并
  提示「服务器已重命名」；改成已有名字会被客户端先拦下（`已有服务器使用这个名称`）。
- `ssh_host action="update"` 新增 `renameTo` 参数：`name` 定位旧档案、`renameTo` 给新名字。
- 数据层新增 `renameProfile(store, input, now)`：换 `servers` 的键，其余字段（含 `createdAt`、
  `passwordRef` / `passphraseRef`）全部保留。**凭据引用是持久化字段、不按名字推导**，所以已保存的
  密码/口令跟着档案走，改名后直接可用，不需要重新输入密码；连接池按名字缓存，改名时断开旧名字的
  连接。
- 校验：目标名已被占用、非法名字、旧名不存在都给出可读错误；`renameTo` 用在 `add` 上会被拒绝
  （新增时直接用 `name` 起名即可）。
- 配置里的 `defaultHost` 不自动改写（那是 Loader 配置）：工具在旧名等于默认服务器时提示去改，
  设置页的「默认服务器」下拉会把不存在的旧名标出来。

### 验证

- 离线：`node --test` **308 例全通过**（新增 `renameProfile` 4 例：换键/保留凭据与时间戳/同名为
  普通更新/缺源名·重名·非法名拒绝；新增 3 例工具行为：`renameTo` 透传到 service、`add` 拒绝
  `renameTo`、`defaultHost` 陈旧时提示）。
- UI 沙箱（`devkit_ui_open`，真实 Loader + 浏览器）：添加 `demo-old` → 编辑改名 `demo-new`
  （名称框 `disabled:false`、成功提示「服务器已重命名」、旧名消失）→ 设置密码 → 再改名
  `demo-final`：`servers.json` 只剩 `demo-final` 一个键，`passwordRef` 仍是
  `DSH_SSH_DEMO_OLD_PASSWORD`（创建时生成、两次改名均未变），界面仍显示「已配置密码」；
  改成已有名字 `other` 时被拦下且表单未提交。
- 工具链路（headless 沙箱）：`ssh_host add demo-old` → `ssh_host update name="demo-old"
  renameTo="demo-new"` → `show demo-new` → `list`，返回与列表都只剩 `demo-new`。

## 0.7.1 — 2026-12-07

### 修复：Windows `ssh_job` 被计划任务的 BelowNormal 默认优先级「饿死」

**现象**（会话 `session-3ddd97d9`，远程 `lldwb-pc-low`）：同样的探针脚本，`ssh_exec`（登录会话，
Normal）里 `import torch` 1.9 s、`from ultralytics import YOLO` 1.26 s、正常退出；换成 `ssh_job`
（S4U 计划任务）就变成 `YOLO` 46.31 s、解释器打完 `DONE` 后卡在退出，甚至 `import torch` 三分多钟
不结束。三次训练因此都没有真正开训，排查方向先后落在命令拼接、参数、数据/权重、TDR、Session 0
CUDA hang、环境损坏上，逐一排除后才定位到这里。

**根因**：Task Scheduler 任务的默认优先级是 `7`，映射到 `BELOW_NORMAL_PRIORITY_CLASS`。该主机上
长期跑着多个 Normal 优先级的 `cmd.exe` 忙循环（各约 4.8 万 CPU 秒），BelowNormal 的任务只分到
约 **0.8 % 的 CPU**：`import torch` 需要几秒 CPU，于是表现为「越来越慢 → 看起来卡死」。`ssh_exec`
所在的登录会话是 Normal，所以同一条命令毫秒级完成——这也是「绕法：改用普通 SSH 前台」有效的原因。

**修复**：

- 计划任务注册时显式 `-Priority 4`（`NORMAL_PRIORITY_CLASS`；实测映射：3 → AboveNormal、
  4/5/6 → Normal、7 → BelowNormal），见 `lib/windows.mjs` 的 `WINDOWS_TASK_PRIORITY`；
- 任务脚本启动后先把**自身**优先级抬到 `Normal` 再拉起子进程（`WINDOWS_JOB_PRIORITY_CLASS`），
  子进程继承——这样即使用旧版本注册的任务、或用户手工改过任务设置，也不会再退化；
- `ssh_job` 与 `ssh_exec` 现在运行在同一优先级，替换关系成立。

### 修复：平台错配预检把 Windows 上的 PowerShell 命令误判成 bash

同一轮排查里发现：`detectPlatform()` 返回的是 `{ kind, family }` 对象，而 `detectShellMismatch()`
拿它和字符串 `'windows'` 比较，条件永远不成立 → **Windows 主机上任何带 `Get-*` / `$env:` 的命令
都被 `ssh_exec` / `ssh_job` 拒绝**，错误信息里还带着没展开的 `${platform}` 占位符。现在
`detectShellMismatch()` 接受字符串或对象（新增 `platformKind()` 归一化），两处调用点也改为直接用
真实平台名拼错误信息。

### 验证

- 离线：`node --test` **301 例全通过**（新增：任务脚本在拉起子进程前抬优先级、注册脚本带
  `-Priority 4`、`detectShellMismatch` 接受 `{kind}` 对象且不再误报 Windows PowerShell 命令、
  `platformKind` 归一化）。
- 真机（`lldwb-pc-low`，Windows 10.0.26300）：用改动后源码生成的 `job.ps1` + 注册脚本在真实
  计划任务里跑同一个探针：`TORCH_OK 1.62 s`、`DONE`、`RC=0`、`job.exit=0`，无 20 秒超时栈转储；
  `torch._C` 回到 18 ms（退化时 1.25 s）。同一探针在退化版本上三分多钟仍未结束。
- 对照实验（定位用）：同一探针在 `ssh_exec` 里用 `start /belownormal` 启动同样被饿死（953 s 超时），
  证明与任务上下文无关、只与优先级有关。

## 0.7.0 — 2026-12-06

> **版本号说明**：这次功能发版本应是 `0.3.0`，但 `v0.3.0` 已被**版本号收敛前的旧 tag** 占用
> （指向「新增远程 Windows 桌面组件」那个旧提交，其 `package.json` 也写着 0.3.0）。旧 tag 按
> §2「收敛」保留不动，于是新编号必须跳过已被占用的名字：`0.3.0 / 0.3.1 / 0.4.0 / 0.5.0 / 0.6.0`
> 全部是旧 tag，本次取 **0.7.0**。
>
> 顺带修了眼禁：`check-plugin-release.mjs` 此前只比「tag 提交里的版本 == 当前版本」，会被
> 同名旧 tag 骗过（本次就发生了：`v0.3.0` 指着几年前那个提交，门禁全绿）。现在新增
> `release-tag-stale-same-version`：tag 之后若还有提交带着同一个版本号，直接判失败。

### 新增：主机键校验（`hostKeyPolicy`，默认 `accept-new`）

**问题**：`ssh2` 在**不传 `hostVerifier` 时完全不校验主机键** —— 服务器出示什么键都接受，中间人
可以静默接管连接。插件此前一直如此（README 里也只写了「已知限制」）。`ssh_setup`（0.2.0）解决的是
「让外部工具信任主机键」，插件自己的连接并未跟进。

**现在**：按 `hostKeyPolicy` 校验，与 OpenSSH 三档语义对齐：

| 策略 | 行为 |
|---|---|
| `accept-new`（默认） | 未知主机：把主机键写进 `known_hosts` 后放行（TOFU）；**已知主机但键不同：拒绝** |
| `strict` | 未知主机也拒绝 |
| `off` | 不校验（旧行为，回退用） |

默认选 `accept-new`：不破坏「第一次连一台新机器」的正常流程，但机器换键（重装系统 / 中间人）
会失败，错误里给出双方指纹与修复指引：

```text
dsh-ssh: ⚠️ 主机键与 known_hosts 记录不符：`[172.16.0.2]:32422`
- 服务器出示：ssh-ed25519 SHA256:FuHuR9bE5NY3nCmw9o0QYyTOc32MpVt3xGLwD8bOnKM
- known_hosts：ssh-ed25519 SHA256:KnwLAWA2w3ZKWd1hiwaNECN8vu/4k/COyfjeAp7GsHs
这可能意味着（a）机器重装/换了主机键，或（b）有人在进行中间人攻击。
确认无误后：删掉 known_hosts 里 `[172.16.0.2]:32422` 的相关行（或用
`ssh_setup { action: "revoke", keepKnownHosts: false }` 再 `apply`），然后重连。
```

实现要点：

- `known_hosts` 与 OpenSSH **共用** `~/.ssh/known_hosts`（`knownHostsFile` 可改），所以
  `ssh_setup` 写进去的条目对插件同样生效，插件在 `accept-new` 下新学的键也能被本机
  `ssh`/`git`/`rsync` 直接用；
- 支持 OpenSSH 的**哈希主机名**写法（`|1|salt|hmac`，`HashKnownHosts yes`）；
- 指纹 `SHA256:…` 与 `ssh-keygen -lf` 的输出**逐字一致**（已交叉校验）；
- 新增 `lib/hostkeys.mjs` 作为唯一实现，`lib/setup.mjs` 重导出（消除两处重复的 known_hosts 逻辑）。

### 验证

- 离线：**299 例全通过**（新增 `test/hostkeys.test.mjs` 11 例：三种 known_hosts 写法、哈希匹配、
  策略分流、拒绝信息含双方指纹、换键时追加不删旧行、指纹与 `ssh-keygen -lf` 对齐）。
- 真机（172.16.0.2:32422，用已授权的私钥认证、临时 `known_hosts` 文件，不动用户的 `~/.ssh`）**5/5**：
  1. `accept-new` + 正确记录 → 连接成功；
  2. `accept-new` + 主机键被换 → **拒绝**且信息含「不符 / 指纹 / 中间人」；
  3. `accept-new` + 未知主机 → 放行并**写入** `known_hosts`（TOFU）；
  4. `strict` + 未知主机 → 拒绝并提示未受信任；
  5. `off` + 主机键被换 → 放行（确认可回退到旧行为）。

## 0.2.0 — 2026-12-06

### 新增：`ssh_setup` —— 让外部工具（git / rsync / git-annex / scp）能用这台服务器

**问题**：插件自己的 `ssh_*` 工具用 ssh2 + 凭据库，不需要本机 OpenSSH；但 `git`、`rsync`、
`git-annex`、`scp` 只认本机 OpenSSH 的密钥与配置，读不到插件凭据库。于是每次要让这些工具
走 SSH，都得手工四步：生成密钥 → 追加到远端 `authorized_keys` → 把主机键写进
`known_hosts`（否则 `Host key verification failed`）→ 写 `~/.ssh/config` 别名。

**手工做还踩了坑**（本次真实发生）：用 PowerShell `Set-Content -Encoding utf8` 写
`~/.ssh/config` 会写入 BOM，ssh 随即报
`Bad configuration option: \357\273\277host` —— 整个 ssh 配置不可用。

**现在**：`ssh_setup` 一次调用完成，且全程幂等。

| action | 作用 |
|---|---|
| `status` | 只读报告：本地密钥 / 远端授权 / known_hosts / ssh config 别名 / 档案认证方式 |
| `apply` | 生成 ed25519 密钥 → 幂等授权到远端（修正 700/600）→ 抓主机键写 known_hosts → 写 config `Host` 块 → 档案切 `auth: key` → **用新密钥重连验证** |
| `revoke` | 删远端公钥行、删 config 块、删 known_hosts 行；可选切回密码认证 |
| `list` | 列远端 `authorized_keys`（类型 / 注释 / `SHA256:` 指纹） |

实现要点：

- 密钥用 `ssh2.utils.generateKeyPairSync` 生成（OpenSSH 格式），**不依赖外部 `ssh-keygen`**；
- `~/.ssh/config` 与 `known_hosts` 一律 **UTF-8 无 BOM** 写入；
- 只替换目标别名的 `Host` 块，其它主机配置原样保留；
- 三个文本文件（config / known_hosts / authorized_keys）的增删都是**纯函数**（`lib/setup.mjs`），
  有 13 条离线单测钉住格式与幂等性。

### 关联改动

- `lib/ssh.mjs`：`SshPool.acquire/open` 新增可选 `hooks.onHostKey`（透传 ssh2 的
  `hostVerifier`），用于抓取服务器主机键；传了该钩子时**绕过连接缓存**（缓存命中就没有握手，
  也就没有主机键可抓）。
- `lib/service.mjs`：`clientFor(profile, hooks)` 透传钩子。

### 验证

- 离线：`node --test` **288 例全通过**（新增 `test/setup.test.mjs` 13 例：指纹/算法解析、
  authorized_keys 按 base64 判重、known_hosts `[host]:port` 写法与换键行为、config 块
  upsert 只动目标块、密钥生成与格式）。
- 真机：用本工具产出的密钥 + `known_hosts` + `config`，让**外部 `git`** 直接
  `git push ssh://<别名>/…` 到 172.16.0.2（端口 32422）**成功**；随后清理了远端公钥与测试仓库。

## 0.1.1 — 2026-12-03

### 修复：SSH 握手期间连接被重置会让整个宿主进程崩溃

**现场**（`crash-2026-12-03T15-35-23-512Z-host.log`）：子代理会话 `c71abd98`（飞牛 NAS 安装验收）对
`lldwb-nas` 发起 `ssh_exec` 时，对端在 SSH 握手完成前把连接重置。宿主进程以
`dsh: fatal uncaught exception: Error: Connection lost before handshake` 退出
（`level: 'protocol'`, `fatal: true`），弹出「应用无法启动或已意外停止」，所有正在跑的会话一起中断。

**根因**：ssh2 在同一条连接上会发**两次**错误。第一次是 socket 级错误（如 `ECONNRESET`），被握手 Promise 的
`once('error')` 消费并让本次连接失败；socket 随即关闭，ssh2 的 `onDone()` 再发一次
`Connection lost before handshake`——而连接池的常驻 `error` 监听**还没挂上**（原来只在握手成功后才挂）。
EventEmitter 对无监听的 `error` 直接抛出 → 未捕获异常 → 宿主退出。这与网络无关，是监听器生命周期问题：
任何一次「握手失败」都可能触发，只取决于第二次错误何时到达。

**改动**：

- `SshPool.open()` 在 `client.connect()` **之前**就挂常驻 `error` 监听（只负责吞掉第二次及后续传输错误，
  保证进程不崩；通道级错误仍由各调用自己的监听器上报），连接池的 `close` 清理也提前到 connect 之前。
- 握手成功返回前检查连接是否已经关闭：服务端在 `ready` 同一 tick 掉线时不再把死连接放进池子
  （否则下一次调用会拿到 "Client not ready"）。
- 新增回归测试（`test/connection-lifecycle.test.mjs`）：本地 TCP 服务端 accept 后立刻
  `resetAndDestroy()`（强制 RST），在**子进程**里跑 `SshPool.acquire()`，断言「连接失败 → acquire 正常
  reject，且进程不因第二次 error 崩溃」。放在子进程里是因为旧代码会直接杀死测试进程。

### 验证

- `node --test "test/**/*.test.mjs"` → **275 tests / 275 pass / 0 fail**（274 → 275，新增 1 条）。
- 修复前后对照（同一脚本、同一 127.0.0.1 强制 RST 服务端）：旧代码退出码 1，stderr 与崩溃日志逐行一致
  （`makeError utils.js:142` / `client.js:753` / `client.js:815`，`level: 'protocol', fatal: true`）；
  新代码退出码 0，输出 `REJECTED: …` + `NO_UNCAUGHT`。
- 真实 Loader 沙箱回归：装进 headless 沙箱 → `skill` 加载 `ssh-remote` → `ssh_host action="list"`
  真实执行并返回（空档案时提示「还没有保存任何服务器」），插件 0.1.1 正常激活。

## 0.1.0 — 2026-12-03

### 新增：大文件分片上传（可续传）+ 默认对大文件生效

**背景**：0.0.2 修掉了「长传输被空闲回收掐断」之后，单流传输不再被插件打断，但它仍是
**全有或全无**：2.39 GB 传到 83% 断掉就要从 0 重来，且整段传输期间 socket 必须一直健康。
用户要求把「大文件改分片」做进插件。

**改动**：

- `ssh_upload` 新增参数 `chunkSizeMB`（默认 **256**，`0` = 不分片）。文件超过该值时：
  1. 按 `<目标>.dsh-ssh-part-0001` … 逐片上传，每片上传后 `stat` 校验大小；
  2. 全部到齐后在远端拼接（POSIX `cat`；Windows 用 PowerShell 流式追加，不依赖 `cat`）；
  3. **校验远端目标大小 == 本地大小**，通过后才删除分片。
- **可续传**：已存在且大小正确的分片直接跳过（`复用 N 片`）；目标文件已完整时整条调用是空操作。
  任何失败都保留分片并在错误里写明「重跑同一调用会从断点续传」。
- 分片大小与远端限制无关：Windows 的拼接脚本按「基名 + 序号」生成路径，命令长度恒定，不受
  分片数影响（远端 cmd 约 1900 字符上限）。
- README：`ssh_upload` 参数表加 `chunkSizeMB`，补分片/续传/2 倍远端磁盘/受限 shell 的边界说明。

### 验证

- `node --test "test/**/*.test.mjs"` → 274 tests / 274 pass / 0 fail；新增
  `test/chunked-upload.test.mjs` 8 条：多片上传+拼接+校验+清理、重复调用空操作、断点续传跳过、
  拼接失败保留分片、`chunkSizeMB: 0` 单流、默认 256 MB 阈值、Windows PowerShell 拼接、预中止。
- 真实 Loader 沙箱回归：装进 headless 沙箱 → `skill` 加载 `ssh-remote` → `ssh_host action="list"` 真实执行。
- 真实服务器分片往返：对 `vps-150-241-207-60` 用新代码分片上传 3 MiB（1 MiB/片）→ 远端
  `sha256sum` 与本地一致 → 分片已清理 → 远端清理。

## 0.0.2 — 2026-12-03

### 修：长传输被连接池空闲回收掐断 → 工具调用永久挂起

**现场**（会话 `6ea5019d`，工单 t-1207）：`ssh_upload` 上传 2.39 GB 训练包，前 5 分钟正常
（6.3 MB/s，已传 83.17%），第 300 秒连接被断开、远端文件冻结；随后 40 多分钟没有任何工具结果，
父代理 5 条消息只能排队，`interrupt_agent` 返回 "interrupt requested" 也无效，最后靠重启宿主才结束。

**根因是三个缺陷叠加**：

1. 连接池的空闲回收定时器在 `acquire()` 时武装、只在**下一次 acquire** 时重排；一次 6 分钟的
   传输期间没有新的 acquire，于是第 300 秒定时器把连接关掉（远端文件 mtime 与「acquire + 300 s」
   只差 0.3 秒）。
2. ssh2 的 `fastPut` 在**本地主动断开**时不触发回调——`cleanupRequests()` 只在收到远端
   CHANNEL_EOF 时执行，本地 `client.end()` 不会补 EOF，在途请求的回调全部丢失，
   `uploadFile` 的 Promise 永不 settle。
3. `ssh_upload` / `ssh_download` 没有声明 `timeoutMs`，运行时不会兜底超时——一个不 settle 的
   工具调用会让整个 agent step 永久等待（运行时文档原文：永不完成的下游调用无法产生超时结果）。

**改动**：

- 连接池新增 operation 租约：`beginOperation()` / `endOperation()`。定时器在租约期间只顺延、
  不回收；最后一个调用结束后重新计时。`service.withOperation()` + `withConnectionLease()`
  在**注册处**包住每个工具调用（含远程桌面组），一条规则覆盖全部工具。
- `withSftp()` 增加断链 / 中止保护罩：与 `client` 的 `close` / `error` 以及调用方 `AbortSignal`
  竞速，连接一断或一取消就 destroy 通道并返回可读错误；工具不可能再永久 pending。
- `ssh_upload` / `ssh_download` 声明 `timeoutMs: 60 分钟` 并把 `exec.signal` 透传给 `withSftp`；
  超时/取消会 settle 成错误结果，运行时据此产出 `TOOL_TIMEOUT`。
- README 更新连接复用口径（空闲回收从「最后一次调用结束」起算、传输期间不回收）与传输的
  断链/超时边界。

### 验证

- `node --test "test/**/*.test.mjs"` → 266 tests / 266 pass / 0 fail；
  新增 `test/connection-lifecycle.test.mjs` 14 条：租约顺延、释放后回收、嵌套租约、断链 settle、
  预中止、传输中中止、监听器不泄漏、工具级断链/中止返回错误、正常上传不受影响。
- 真实 Loader 沙箱回归：装进 headless 沙箱 → `skill` 加载 `ssh-remote` → 下一步
  `ssh_host action="list"` 真实执行并返回。
- 真实服务器往返：对 `vps-150-241-207-60` 上传 1 MiB 随机文件 → 远端 `sha256sum` 一致 →
  下载回来哈希一致 → 远端清理。

## 0.0.1 — 2026-12-02

### 修：版本号收敛（`1.35.0` → `0.0.1`）+ CHANGELOG 标题位置

**版本号收敛：`1.35.0` → `0.0.1`（按 `dsh-plugin-devkit` `conventions.md` §2 档位规则；本次是文档 / 版本修正 = 补丁档）。**

- `1.35.0` 不符合 §2 的递增规则：本插件历史里没有"整体变化"，功能档共 6 次，`0.6.0` 之后的
  功能发版应为 `0.7.0`；
- 已推送的 `v1.35.0` tag 按 §12.3 不移动、不重打；下一次发版按"收敛"流程从 `0.0.1` 重新起算；
- 顺带修复上一版 CHANGELOG 的写入错误：`## 1.35.0` 标题被拼到上一行末尾且追加在文件末尾，
  现按时间倒序移到顶部。

## 1.35.0 — 2026-12-02

### 改：三条失败路径给可执行诊断（按真实会话数据）

**实测依据**（会话 `8aa0c69b`「B站录播姬界面重构与转码优化」，473 次 SSH 调用 / 21 次失败 = 4.4%）：

| 失败模式 | 次数 | 当时的表现 |
|---|---|---|
| `connection … the SSH handshake timed out` | 8 | 已有的重试/熔断覆盖 |
| `there is no server named "lldwb-nas-ip"` | 1 | 只给全量清单，模型只能重试或猜 |
| `the ssh2 dependency is not installed` | 1 | 发生在 **profile 里的部署拷贝**，但提示让人去源码目录装 |
| 长任务用 `ssh_exec` 死等（300s×2 / 184s / 123s） | 4 | 超时后远端仍在跑，白等 |

**改动**：

1. **把「手动重载 client 半」的过时说法删掉**（上一版已修，这里不重复）——本版聚焦下面三条。
2. **服务器名打错 → 给最近的名字**：新增 `suggestServerName`（编辑距离，阈值按名字长度自适应），
   `lldwb-nas-ip` 现在会直接变成 `Did you mean "lldwb-nas"?`，`gpu490` → `gpu4090`；
   一台都没存时给"先建档"的指引。
3. **`ssh2` 缺失 → 区分源码目录与部署拷贝**：新增 `explainSsh2Failure`。实测那条错误来自
   `…/profiles/desktop/plugins/dsh-ssh/node_modules/.pnpm/ssh2@1.17.0/…`——是**部署拷贝**且依赖没跟过来，
   现在直接说清「用 `install_bundle` 重装成 junction，或在该部署目录 `pnpm install --prod`」。
4. **同一主机多档案 → 显式提示**：新增 `duplicateHostProfiles`，`ssh_host action="list"` 会对同 `host:port`
   的多份档案给出警告（现场 `lldwb-nas` 与 `100.72.122.57:32422` 是同一台 NAS，行为不一致时易误判成两台）。

### 验证

- `node --test "test/**/*.test.mjs"` → 252 tests / 252 pass / 0 fail；
- 新增 `test/diagnostics.test.mjs`（9 条）：编辑距离、近似名字（含大小写与"差太远不猜"）、
  错误文案、部署拷贝 vs 源码目录、重复档案归组（同 host 不同端口不算）；
- 真实档案验证：`lldwb-nas-ip` → `lldwb-nas`、`gpu490` → `gpu4090`。

## 0.6.0 — 2026-12-01

### 新增：`ssh_deps` —— 远程依赖「先查 → 本机下载（系统代理）→ 上传 → 离线安装 → 验证」

把之前手工拼接的流程固化成工具（参考真实会话里验证过的离线 wheel 安装做法）：

1. **先查机器有没有**：远端 `python3 -V` + `uname -m` 探平台，逐个 `import` 检查；
   已有的包不动，不浪费一次下载/上传；
2. **本机下载**：`pip download --only-binary=:all: --platform <manylinux> --python-version <ver> --abi cp3XX`，
   自动读系统代理（Windows 注册表 / 环境变量）；
3. **测速回退**：本机下载低于 `localRelayFloorKBps` 或失败 → 回退服务器直连并说明原因；
4. **上传 + 离线安装**：SFTP 上传 wheelhouse，远端 `pip install --no-index --find-links=<dir>`，
   随后再 `import` 验证（不是看 pip 说成功就算）；
5. **异常即返回**：缺 python / 缺 pip / wheel 平台不匹配 / 磁盘满 / 无权限，都返回原始输出与下一步动作，
   不做无意义重试。

输出里 `mode` 说明实际路径（`already-satisfied` / `local-relay` / `remote-direct`），
`evidence` 保留每一步的原始输出，方便核对。

### 实测（真实远端，2026-12-01）

- **端到端跑通**：目标 mac-mini（macOS arm64 / Python 3.9，缺 `tabulate`）——本机 `pip download`
  下载 `tabulate-0.9.0-py3-none-any.whl`（35 KB）→ 上传 34.4 KiB → 远端 `pip install --no-index --find-links`
  成功 → `import tabulate` 验证 0.9.0；随后卸载清理。
- **发现并修掉两个真实缺口**：
  1. **跨 OS 平台标签**：只处理 Linux 会把 macOS 目标下成 Windows wheel；现在按 `uname -s` 区分
     `linux`（manylinux）与 `darwin`（macosx_11_0_arm64 / macosx_10_9_x86_64），未知平台直接回退服务器直连；
  2. **本机 Python 不可用**：本机 `python.exe` 实测是 Windows 商店占位符（`pip` 不存在），原来会静默失败；
     现在按「配置 → DSH 自带 runtime Python → PATH」顺序找**真能跑 pip** 的解释器，都找不到就明确回退。
- 另一个真实远端（云 GPU pod）实测 **Python 被裁剪、无 pip/ensurepip**：`ssh_deps` 会直接返回
  「先 `python3 -m ensurepip --upgrade`」的可执行错误，而不是卡在下载。

### 验证

- `node --test "test/**/*.test.mjs"` → 243 tests / 243 pass / 0 fail；
- 新增 `test/deps.test.mjs`：包名校验、版本解析、平台标签、pip 参数（含"离线必须 --no-index"）、
  安装结果归类、失败建议、已有/缺失拆分、字节统计。

## 0.5.0 — 2026-12-01

### 新增：本机中转优先（系统代理 + 测速回退），服务器缺依赖时先本地下再上传

**实测依据**（2026-12-01，PyPI 55MB pyarrow wheel）：

| 路径 | 实测速度 | 55MB 预计耗时 |
|---|---|---|
| 本机直连（不走代理） | 156 KB/s | ~350 s |
| **本机走系统代理** | **903 KB/s** | **~61 s** |
| 本机上传到云 GPU（SFTP） | 4.75 MB/s | ~12 s |
| 云主机直连 PyPI | 501 KB/s | ~110 s |

结论：**本机走代理再上传（~73 s）比服务器直连（110 s）快约 1.5 倍**；不走代理反而慢 3 倍。

**改动**：

- `ssh_fetch` 的 local-relay 改为**默认走系统代理**下载（自动读 `HTTPS_PROXY` 等环境变量，
  Windows 上读注册表 `Internet Settings` 的 `ProxyEnable`/`ProxyServer`），并实测下载速度；
  低于 `localRelayFloorKBps`（默认 256 KB/s）且文件 ≥512KB 时**自动回退服务器直连**，摘要里写明原因。
  显式 `mode="local-relay"` 不参与回退；`localRelayFloorKBps: 0` 表示永不回退。
- 新增配置：`downloadBackend`（auto/curl/fetch）、`systemProxy`、`proxyUrl`、`localRelayFloorKBps`。
- 技能文档新增「服务器缺依赖 / 装包很慢：本机下载 → 上传 → 本地安装」工作流与判据。

### 验证

- `node --test "test/**/*.test.mjs"` → 233 tests / 233 pass / 0 fail；
- 新增用例：代理解析（env / 注册表 / 手动）、`NO_PROXY` 匹配、判速（小样本不判、阈值 0 不回退）、
  三条 `ssh_fetch` 回退行为（自动回退 / 永不回退 / 显式模式不回退）。

## 0.4.0 — 2026-12-01

### 新增：连接级重试与熔断、平台错配预检、超时可执行提示

**背景（真实会话统计）**：一个远程训练会话里 801 次 SSH 调用，p90 37.7 秒、p99 181 秒、
最长 50,236 秒；错误里 `the SSH handshake timed out` 19 次、`could not open a command channel` 6 次、
DNS 解析失败 3 次——都是**连接层**问题，却每次都要模型重发一轮；另有 PowerShell 命令发到 Linux 主机
导致的 `bash: syntax error`，以及长命令超时后重复执行。

**改动**：

- **连接级自动重试**：握手超时 / 通道打不开 / DNS / ECONNRESET 等连接错误自动重试（`retries` 默认 1，
  退避 `retryBackoffMs` 默认 400ms）；**命令本身非零退出不重试**（避免重复副作用）。
- **熔断**：同一主机连续连接失败 `connectFailureThreshold`（默认 3）次后熔断 `connectCooldownMs`
  （默认 60s），熔断期内直接返回可执行错误（"先检查网络与主机状态，不要原地重试"）。
- **平台错配预检**：`ssh_exec` / `ssh_job` 在发送前检测「PowerShell 语法 → POSIX 主机」与
  「bash 语法 → Windows 主机」，直接给出等价写法建议，而不是让远端 shell 抛语法错误。
- **超时提示**：`ssh_exec` 超时结果明确说明"远端进程可能仍在运行、长任务改用 `ssh_job` 起任务再查日志"，
  避免重复执行同一条长命令。

### 验证

- `node --test "test/**/*.test.mjs"` → 224 tests / 224 pass / 0 fail；
- 新增用例：平台错配双向检测与不误报、连接级错误分类（可重试 vs 不可重试）。

## 0.3.1 — 2026-11-27

### Fixed

- **`ssh_desktop_action action="sequence"` 丢掉步骤结果**：当步骤里含 `text` / `key` 时，agent 的
  `Invoke-TypeText` / `Invoke-KeyTap` 会把自身返回值写进 PowerShell 管道，冒泡成 `sequence` 的多个输出，
  于是响应 `data` 是数组 `[text 结果, key 结果, 序列摘要]`。组件按对象解析时 `stepCount` / 失败信息全丢
  （真机表现：动作确实执行了，却回报「序列 0 步」）。现在由 `selectAgentData()` 按形状取带
  `steps` / `stepCount` 的元素，并用单测钉住该形态。agent 自身的修复归 `dsh-desktop-control`（它的本地工具
  同样受影响），本组件不依赖某个具体版本。
- 截图/操作流程在真机复测：`sequence` 现在正确回报 6 步、0 失败，保存文件内容逐字一致。

### Changed

- `test/live-remote-desktop.mjs` 新增**可选的真实操作闭环**（`DSH_SSH_LIVE_OPERATE=1`）：启动独立记事本 +
  临时文件 → 聚焦、点击、输入中文、Ctrl+S → 用 SFTP 读回文件逐字核对。清理只关自己的标签/实例：
  测试前记录是否已有记事本，若本测试独占该实例才结束它（Windows 11 记事本单实例带标签，全局误杀会关掉用户标签页）。

## 0.3.0 — 2026-11-27

### Added

- **远程 Windows 桌面组件**（前提：`dsh-desktop-control` 已安装并启用）：
  - 两个按需工具：`ssh_desktop_screen`（`info` / `windows` / `screenshot` / `ui_dump`）与
    `ssh_desktop_action`（`focus` / `move` / `click` / `drag` / `scroll` / `down` / `up` /
    `key` / `text` / `sequence` / `ui_invoke` / `ui_set_value`），由新 skill
    `ssh-remote-desktop` 门控；`remoteDesktop: false` 关闭整组。
  - **复用而不是复制**：桌面实现仍来自 `dsh-desktop-control` 的 `scripts/desktop-agent.ps1`
    （DPI 感知、点击阶梯、截图降级、UIA）。`lib/desktop-control.mjs` 从当前 profile /
    `process.argv` / `module URL` / `profiles/*` 定位已安装的包，并校验必需 op；
    「是否启用」在每次门控与调用时问运行中的工具注册表（`desktop_screen_info`），
    禁用 `dsh-desktop-control` 后下一步即隐藏，组件未安装时整组不注册且插件其余部分照常。
  - **传输**：SSH 会话在 Session 0，没有交互式桌面；组件在远端注册**交互式计划任务**
    （Interactive logon + Highest），把代理跑进用户会话。每次调用 = 「SSH → 起任务 →
    代理执行 → 回传」一次往返；请求/响应走远端目录下的文件，截图远端落盘后 SFTP 取回本机。
  - **编码**：代理 stdin/stdout 用 `.cmd` 的操作系统级重定向（`<` / `>`），避免 .NET 字符串
    管道按控制台代码页解码 UTF-8（实测中文窗口标题会变 `绠＄悊鍛?`）。
  - **不打扰远端用户**：任务经 `wscript.exe` + `agent.vbs` 以隐藏窗口启动。实测直接让计划任务
    跑 `cmd` 会在远端桌面弹出抢焦点的控制台窗口，导致 `info`/`windows` 报告的前台窗口其实是
    自己的控制台、且其 hwnd 每次调用都变；隐藏启动后前台窗口与 hwnd 恢复正常。
  - 截图的 `maxWidth: 0` 可选不缩放，此时图内像素 = 物理像素，便于把「图里看到的点」
    直接换算成点击坐标；返回 `frame` / `scale` 供缩放模式换算。
  - 失败可诊断：超时按「有没有 explorer 交互式会话 / 任务状态 / LastTaskResult」给结论；
    响应缺失时自动重传代理并重试一次；远端代理的 stderr 尾巴进诊断。
  - 新增配置：`remoteDesktop` / `remoteDesktopControlDir` / `remoteDesktopTimeoutMs` /
    `remoteDesktopScreenshotMaxWidth` / `remoteDesktopIndicator`。
- 新增 `lib/desktop-control.mjs`、`lib/remote-desktop.mjs`、`lib/tools-remote-desktop.mjs`、
  `lib/skill-remote-desktop.mjs`、`lib/skill-remote-desktop-content.md`。
- 新增 `test/remote-desktop.test.mjs`（30 条：远端脚本结构 / 包定位 / 线协议 / 两工具全 action
  的 schema 校验 / 双门控与前提失效）与 `test/live-remote-desktop.mjs`（env 驱动的 Windows
  真机 E2E，9 步：info / windows / 截图取回 / move / 隐藏启动器 / sequence / ui_dump / 前提拦截）。
- 真实 Windows 主机 E2E：9/9 通过（含截图 2560×1440 取回、UIA dump 50/467 元素、
  计划任务动作为 wscript + agent.vbs）。

### Changed

- `index.js` 的门控抽成 `createSkillGate()`（`createToolGate` 保留为 `ssh-remote` 的包装），
  支持第二组工具自己的 skill 名与运行时前提判定；插件就绪日志新增远程桌面组件状态。
- `cordis.patch.yml` 补齐全部配置字段与注释；README 新增「远程 Windows 桌面」一节，
  并更新加载方式、配置、安全、限制、故障排查、实现结构与测试说明。

## 0.2.2 — 2026-11-26

### 文档：README 整理为只描述当前版本，补清单仓库字段与发版 tag

纯文档改动，无行为变化：README 只保留当前版本的能力、安装、用法、配置、边界与安全说明，
删去版本史、验证/回归记录与日期；`package.json` 的 `repository` / `homepage` / `bugs`
核对为指向本仓库；补 annotated tag `v0.2.2`。

## 0.2.1 — 2026-11-25

### 文档：README 补「加载方式」标记（devkit 约定 §10.0）

纯文档改动，无行为变化：README 顶部新增「加载方式」一节，写明 按需（skill 门控）；
并补上 skill 入口与 `onDemand: false` 退路（或常驻理由）。标记行原文：

```text
加载方式：按需（skill: `ssh-remote`；入口：`skill` 工具 / `/ssh-remote`；关闭：该行 config 设 `onDemand: false`）
```


## [0.2.0] - 2026-11-24

### Added

- **Windows 远端支持（自动识别）**：`ssh_host test` / `ssh_exec` / `ssh_upload` / `ssh_download` /
  `ssh_fetch` / `ssh_job` 全部可在 Windows OpenSSH 上使用。
  - 平台探测：先 `uname -s`（成功 = POSIX），失败再用 PowerShell 读 Windows 版本（成功 = Windows）；
    MINGW / MSYS / CYGWIN 的默认 shell 也算 Windows。结果缓存在连接上，每条连接只探测一次。
  - 命令执行：Windows 上统一包进
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64>`；
    包装器设置 UTF-8 输出、分离 stdout / stderr，用 per-call nonce 标记带回真实退出码
    （命令自己 `exit N` 时用 SSH 通道关闭码兜底），并支持 `cwd`。修掉了 0.1.0 在 Windows 上
    `'uptime' 不是内部或外部命令` 的误报（根因是 POSIX 探测命令 + `printf $HOME` 探测 home）。
  - 路径：逻辑路径用 Windows 写法，SFTP 边界转 `/C:/...`；`defaultRemoteDir`、`~`、相对路径、
    `C:\` / `C:/` / `/C:/` 都支持；UNC 路径明确报错。
  - `ssh_job`：Windows 上用**计划任务**启动（`Start-Process` 的子进程会随 SSH 会话被杀，
    实测计划任务可存活）；`job.ps1` 以 UTF-8 BOM 写入（PowerShell 5.1 否则按 ANSI 读，中文路径
    会变成 `娴嬭瘯` 之类）；用户命令在子 PowerShell 中运行，命令里的 `exit` 不会吞掉退出码文件；
    `status` / `log` 走 SFTP（字节范围精确）；`stop` 结束进程树、写 `job.exit=143` 并删除计划任务；
    任务脚本在写完退出码后还会**自行注销计划任务注册**（运行中的实例不受影响，实测），所以
    已完成但从未被轮询的任务也不会留下计划任务；`status` / `list` 仍会兜底清扫崩溃任务。
  - `ssh_fetch remote-direct`：Windows 上依次用 `curl.exe` / `wget.exe` / PowerShell
    `Invoke-WebRequest`。
  - 新增 `lib/windows.mjs`（包装器、路径、计划任务脚本）与 `test/windows.test.mjs`（40 条）。
  - 新增 `test/live-windows.mjs`：env 驱动的 Windows 手动 E2E（17 个 step，缺环境变量时跳过），
    覆盖 UTF-8 / 退出码 / cwd / 路径解析 / 文件与目录传输 / 两种 fetch / job 全流程 / 计划任务
    自注销与远端清理。用法见文件头注释。
- 文档：README 新增「Windows 远端」一节，已知限制与故障排查同步；`ssh-remote` skill 正文补充
  Windows 用法（命令按 PowerShell 写、路径写法、命令长度上限、计划任务语义）。

### Fixed（发布前独立审查发现）

- **Windows `ssh_job` 丢失命令退出码**：用户命令在子 PowerShell 中运行，而 PowerShell 进程默认
  以 0 退出，父脚本读到的 `$LASTEXITCODE` 恒为 0 —— `cmd /c exit 3` 会被记成成功。子脚本现在
  显式 `exit $dshChildCode`（取自 `$LASTEXITCODE`），job.exit 记录真实退出码。
- **`Write-Host` / `Write-Warning` / `Write-Verbose` 的 CLIXML 噪音与丢失**：包装器原先只合并
  `2>&1`，信息流（6）/警告（3）/详细（4）未合并，`Write-Host` 被 PowerShell 序列化成
  `#< CLIXML` 写进 stderr（一次 `ssh_exec` 可达 1 KB），job 日志里的 `Write-Warning` 直接丢失。
  现在包装器与 job 子脚本都合并 `2>&1 3>&1 4>&1 6>&1` 并按记录类型分流
  （Error/Warning/Verbose/Debug → stderr，其余 → stdout）。
- **计划任务起不来却返回幻影 job**：`ssh_job start` 注册任务后轮询 PID，拿不到就静默返回
  `pid: null`，调用方此后永远 `unknown`。现在改为查询 Task Scheduler 的 state / LastTaskResult
  并抛出可读错误，同时清掉任务注册。
- **计划任务主体改为 S4U**：默认 `Interactive` 只在该用户有交互式登录会话时才能启动（无头 SSH
  主机的常态是不满足）。改用 `New-ScheduledTaskPrincipal -LogonType S4U`，并用 canonical
  `WindowsIdentity` 名字（实测工作组机器上 `$env:USERDOMAIN` 是 `WORKGROUP`，
  `WORKGROUP\user` 无法映射）。S4U 不保存密码，任务只能访问本地资源。
- **CJK 日志的 `nextOffset` 漂移**：原实现按「解码后字符串的 UTF-8 字节数」推进 offset，而 SFTP
  字节范围可能切在多字节字符中间（U+FFFD + 每次多算 1–2 字节）。现在 `readRemoteRange` 回退到
  UTF-8 字符边界，`log` 用实际消费的 `bytes` 推进。
- **`stop` 对已结束任务伪报 143**：进程已不存在（`GONE`）时不再写 `job.exit=143`。
- **慢链路上 `ssh_job start` 过慢**：PID 轮询原先每轮新开一个 SFTP 会话（最多 15 次），实测
  慢链路下 start 需要 84–202 秒。现在 PID 等待在注册脚本内部完成（一次 exec 往返），失败时
  保留 job 目录并在错误里说明，便于排查。
- **`maxBytes` 1–3 的 CJK 日志不前进**：小于一个字符的窗口会被 UTF-8 边界 trim 成 0 字节，
  按 `truncated` 循环的调用方会空转；现在自动加宽到能容纳一个字符的窗口。
- **PID 缺失的诊断时机**：若 Task Scheduler 显示任务已在 `Running`，先再等一轮（3 秒）才报错，
  避免把「慢启动」误判成「起不来」。
- **命令长度上限文案**：实测约 1900 字符，文档、报错与注释从「约 2000」修正。
- **测试补强**：`test/windows.test.mjs` 34 → 40 条（子脚本退出码、流合并、空 taskName、
  UTF-8 字节边界、1 字节窗口、stop 语义、PID 缺失诊断）；`test/live-windows.mjs` 增加
  Write-Host、失败命令退出码、CJK 分块（100 字节，真正切在多字节字符中间）、计划任务清理断言。
- 其余审查意见：`env` 双重下发、过期注释、Windows job 目录硬编码、`ssh_job` 描述与
  README 口径同步。

### Changed

- `ssh_exec` / `ssh_job` 的 `command` 在 Windows 远端按 **PowerShell** 语法解释（POSIX 远端不变）。
- `ssh_host test` 的 Windows 探测改用 `MachineName` / `OSVersion` / `Win32_OperatingSystem` 的
  启动时间（`[Environment]::TickCount64` 在 PowerShell 5.1 上不存在，已避开）。
- `node --test "test/**/*.test.mjs"` → **189/189 通过**（原 149 条全绿 + 新增 40 条）。
- 真实主机端到端（一台 Windows 10.0.26200 OpenSSH 验证机，默认 shell 为 cmd.exe）：
  开发期自有 e2e 20/20 通过——`ssh_host test`（返回
  `platform: Windows 10.0.26200.0`）/ exec（UTF-8 中文、退出码、stderr 分离、`cwd=~` 与相对
  路径、长命令的可执行报错）/ upload · download（`C:\` 绝对路径、目录树、中文+空格文件名）/
  fetch（local-relay + remote-direct）/ job（start → status → log → list；长任务 stop 后退出码
  143、进程消失）。发布前的独立 reviewer 复验 PASS（3 个 Major 关闭），独立 verifier 的
  36 用例矩阵与针对性复验结果见 README「回归记录」。开发过程中的残留探测目录已清理。

## [0.1.0] - 2026-11-24

### Changed

- **行为变化：六个 `ssh_*` 工具改为「按需加载」（skill 门控）**。工具默认**不进**模型工具表
  （每请求省下约两万字符 schema），模型加载本插件自带的 `ssh-remote` skill 后从**下一个模型步**
  出现。三个来源都算已激活：模型用 `skill` 工具加载、用户 `/ssh-remote` 斜杠调用、resume/fork
  后请求头里已声明过本插件工具（内存标记会丢，靠这个兜底）。
  - 新增 `lib/skill.mjs` + `lib/skill-content.md`：运行时 skill（`ctx.skills.register`）。正文是
    使用说明书——`ssh_host` 先建档（密码走凭据库、不要在会话里贴）→ `ssh_exec` 跑单命令 /
    `ssh_upload` · `ssh_download` 传文件 / `ssh_job` 跑长任务（start/status/log/stop），以及
    `ssh_fetch` 的 `local-relay` 与 `remote-direct` 怎么选、什么时候**不该**用本工具集；正文里
    写明「工具是按需的，加载本技能后从下一步出现」。
  - `index.js` 新增 `createToolGate()`，六个工具按 `{ when }` 注册。**fail-open 判据是
    `ctx.tools.get('skill', agent)`**——不是 `ctx.get('skills')`：web 组合里 skills 服务在 preset
    scope，宿主平面看不到它，用它判会永远 fail-open（等于没门控）。
  - 新增配置项 `onDemand`（`z.boolean().default(true)`，**非 volatile**）：设 `false` 恢复 1.1.x
    的常驻行为。它决定的是「工具怎么注册」，所以只在**插件加载时**读一次——改完要禁用再启用
    本插件（或重启 dsh），不是下一次工具调用就生效。`cordis.patch.yml` 已加该字段与注释
    （id 定向 patch 会整体替换 config，五个字段要写全）。
  - 没有 `skill` 工具的模式（`minimal` 等）自动 fail-open，工具保持常驻。
- 新增 `test/on-demand.test.mjs`（12 条）：默认门控 / 加载后放行 / 别的 skill 不放行 /
  失败调用不放行 / 斜杠调用 / resume 兜底 / 请求头抛错 / `agent` 未定义 / fail-open /
  `onDemand:false` / `Config` 默认值 / skill 定义与正文校验。
- `node --test "test/**/*.test.mjs"` → **149/149 通过**（原 137 条全部保留为绿 + 新增 12 条）。
- **沙箱真实 Loader 回归**（devkit headless 沙箱 `ondemand-dsh-ssh`，装本包 0.1.0）：
  ① 加载技能前调 `ssh_host` → `Error: unknown tool "ssh_host"`；
  ② `skill {"name":"ssh-remote"}` → 返回以 `<skill_content name="ssh-remote">` 开头；
  ③ 再调 `ssh_host {"action":"list"}` → 真实执行并返回「还没有保存任何服务器。…」。
- 同步 `BUILD` 构建戳；README 新增「按需加载」小节与 `onDemand` 配置说明。

## [0.0.10] - 2026-11-19

### Changed

- 适配 **DSH 0.2.2-rc.5**：删除设置页 RPC 路由上 master-only 的 `auth: 'required'`
  死配置（rc.5 的 `WebRoute` 没有 `auth` 字段，`register()` 会静默忽略），并修正
  「rc.3 起路由默认 `required`、未登录 503」的错误注释——该机制只存在于 master 基线。
  **认证语义不变**：handler 内 `connection.admit(req)` 是 rc.5 上唯一的准入判断，保留不动。
- 同步 `BUILD` 构建戳；单测 `node --test "test/**/*.test.mjs"` → **137/137 通过**。

## [0.0.9] - 2026-11-14

### Changed

- 适配 **DSH 0.2.2-rc.3**：设置页的 `/dsh-ssh` prefix 路由在 `webServer.register()` 里显式声明
  `auth: 'required'`（`lib/rpc.mjs`），并同步 `BUILD`。
  - 目标版本 WebServer 新增 `auth: 'anonymous' | 'required' | 'deny'`（默认 `required`），官方
    `client-connection` 的 `/api` 路由同样显式写 `'required'`。本路由只给已登录的设置页用，
    显式声明让「必须认证」进入注册契约，不再依赖默认值。
  - **认证语义不变**：handler 内继续用 `connection.admit(req)`——rc.2 的 WebServer 完全不做路由
    准入（`handle()` 直接调 `handler(req, res)`），`admit()` 是 rc.2 上唯一的认证；目标版本
    `admit()` 仍在且 `PeerAdmission` 形状不变（`{peer}` | `{rejection}`），保留为双保险。
  - **向后兼容 rc.2**：rc.2 的 `register()` 只做 `(kind, path)` 去重后原样存表，多出的 `auth`
    键被静默忽略（已从本机 `app.asar` 的 rc.2 `dsh-host-webserver/lib/index.js` 核实）。
- **核对无其它破坏点**：`ctx.tools.register(definition)`、`ctx.get('credentials')` 的
  `resolve/describe/set/unset`（签名与 `CredentialInfo.configured` 均未变）、
  `settings.configure({auto:false}, owner)`、`configForms.get/whileServed`、`plugins.item`、
  `remote.credentials` 注入名、`connection.rpc.call` 在目标版本均存在；未使用 `ctx.root`、
  `Service.config`、`rankByName`、已删除包子路径等破坏点。
- `node --test` → **137/137** 通过。

## [0.0.8] - 2026-11-12

### Changed

- 适配 **DSH 0.2.2-rc.2**。**无代码改动**——用到的 Host / Client 契约在 rc.2 均未发生破坏性变化，
  本次只补回归证据与版本记录：
  - Host：`ctx.tools.register`、`ctx.get('credentials')` 的 `resolve/describe/set/unset`、
    `ctx.connection.rpc.handle` / `ctx.webServer`、`ctx.inject(['settings'])` 后
    `settings.configure({ auto: false }, fiber)`（rc.2 签名未变）逐个核对通过；
  - Client：`configForms.get()` / `configForms.whileServed()`、`plugins.item` 槽位、
    `remote.credentials`、`@deepseek-ai/dsh-client-ui-primitives` 的 `SettingsForm` /
    `SettingsFormModel` / `settingsNumberField` / `SettingsValueField` / `Switch` 在 rc.2 源码中均存在。
- 回归证据：devkit web 沙箱 `b-ssh`（真实 Chrome + 真实 Loader）里 client 半进入页面清单、
  打开时控制台 0 错误；真实点击流程（关预览说明 /「开始使用」→ 侧边栏「插件」→ 点「SSH 服务器」）
  打开设置页：标题/描述/图标、服务器列表（0 台 + 刷新 / 添加服务器）、默认行为三段
  （默认服务器下拉、单次输出上限 65536、连接超时 15000、优先本地下载后上传开关）、保存、
  存储位置（`servers.json` 路径 + 密钥存储 + 构建戳）全部渲染；点「添加服务器」后表单完整出现
  （名称 / 主机 / 端口 22 / 用户名 / 认证方式 / 密码 / 私钥 / 备注 / 默认远程目录 + 添加/取消），
  点「取消」后表单关闭、空状态恢复。
- `node --test` → **137/137** 通过。

## [0.0.7] - 2026-11-11

### Changed

- **图标重绘**：36×36 蓝渐变终端窗口 + 白色 `>_` + 青绿服务器机架（2 个 LED + 状态线），
  语义仍是「远程终端 + 远端主机」，机架由两条独立色条收敛为一个带指示灯的机箱轮廓。
- **卡片插画 data URI 同步**：用 devkit 的 `scripts/embed-plugin-artwork.mjs` 把新 `icon.svg`
  字节重新写入 `client.js` 的 `ITEM_ARTWORK_URI`（`--check` 一致）；`node --test` → 137/137 通过。

## [0.0.6] - 2026-11-10

### Changed

- **图标按官方矢量语言重绘**：36×36 蓝渐变终端窗口 + 白色 `>_` + 两条青绿服务器条，语义收敛为
  「远程终端 + 远端主机」；配色只用官方 artwork 调色板（`#69B9FF→#324DE2`、`#45E7A4→#05909D`）。
  规范见 devkit skill `dsh-plugin-development/references/icon-design-language.md`。
- **「内置插件配置」卡片插画**：client 半新增 `ITEM_ARTWORK_ID` / `ITEM_ARTWORK_URI` /
  `registerItemArtwork()`，在 `apply()` 的 `ctx.effect` 里把 `icon.svg` 的 data URI 登记进
  `globalThis.__DSH_PLUGIN_ITEM_ARTWORK__['dsh-ssh']`。没打 devkit 补丁的部署不受影响（该注册表没人读）。
- 新增 `test/client-artwork.test.mjs`（6 用例）：常量与 `icon.svg` 逐字节一致、36×36 准入、
  注册/注销语义（含"不误删同 id 后来者"）。`node --test` → 137/137 通过。

## [0.0.5] - 2026-11-06

### Changed

- 适配 **DSH 0.2.2-rc.1**。**无代码改动**——用到的 Host / Client 契约在 0.2.2 未发生破坏性变化，
  本次只补回归证据与版本记录。`node --test` → 131/131 通过。
- 回归证据：真实桌面版（0.2.2-rc.1）行 `ssh` 为 `active`，`ssh_host list` 正常；devkit web 沙箱（`ui-ssh`）
  的 client 半进入页面清单，点「插件 → SSH 服务器」后设置页完整渲染（服务器列表 / 默认行为三段 / 保存 /
  存储位置），点「刷新」RPC 成功回包，控制台 **0 错误**。

版本号 0.0.5 对应 `index.js` 的 `BUILD = '2026-11-06.1'`。

## [0.0.4] - 2026-10-27

### Changed

- 插件图标改为手绘 SVG（`icon.svg`，替换上一轮的 PNG 位图），对齐 dsh 官方插件图标的矢量语言（36×36、透明底、官方蓝色渐变、同一描边与留白）。

版本号 0.0.4 对应 `index.js` 的 `BUILD = '2026-10-27.2'`。

## [0.0.3] - 2026-10-27

### Changed

- 插件图标换成 gpt-image-2.5 生成的 PNG 图标（256×256，圆角透明）。

版本号 0.0.3 对应 `index.js` 的 `BUILD = '2026-10-27.1'`。

## [0.0.2] - 2026-10-21

### Fixed

- **相对远端路径现在总是解析成绝对路径**。此前 `defaultRemoteDir` 为空时，`ssh_upload` / `ssh_download` / `ssh_fetch` 的 `remotePath` 会保留相对形式；而 SFTP 会话的默认目录与远端 shell 的登录目录并不保证一致，`curl -o` 与 `mkdir` 又都相对各自的工作目录——同一个相对路径可能落到两个不同位置，甚至直接失败（`curl: (23) Failure writing output to destination`）。现在没有默认目录时以**登录 home** 为基准（每条连接探测一次并缓存），与 `~` 的展开规则统一。
- `mkdirp()` 对相对路径的处理：此前把相对路径也按根目录拼接（`a/b` → `/a/b`），现在按会话当前目录正确逐级创建。
- `ssh_fetch` 的 `remote-direct` 模式改用 `curl -fsSL`（成功时静默、失败时显示错误），不再把下载进度条混进错误信息。

版本号 0.0.2 对应 `index.js` 的 `BUILD = '2026-10-21.4'`。

## [1.1.1] - 2026-10-21

### Fixed

- `ssh_fetch` 的 `mode` 传了枚举外的值时，现在**显式报错**（`mode 必须是 auto、local-relay 或 remote-direct 之一`），不再静默回退到默认模式。起因：实测当前 dsh 运行时**不会**在 `execute` 之前拦截参数 `enum`，非法值会真的进入工具——静默回退会让调用方以为指定模式已生效。
- 连接池的空闲回收定时器改为**每次复用连接时重新计时**。此前只在建立连接时设一次，于是一段持续使用的会话会在连接建立满 5 分钟时被强制断开一次（虽然下一次调用会透明重连）。
- 读取 `servers.json` 时，`{"servers": []}` 这类形状（`servers` 是数组）现在按"文件损坏"报错，而不是当作空档案继续运行。

版本号 1.1.1 对应 `index.js` 的 `BUILD = '2026-10-21.3'`。

## [0.0.1] - 2026-10-21

### Added

- **第六个工具 `ssh_fetch`**：把 URL 上的文件直接放到服务器——不用先下载到本机再手动上传。两种模式：
  - `local-relay`（默认）：在运行 dsh 的机器上下载（流式落临时文件），再经 SFTP 上传到 `remotePath`，结束后清理临时文件；适合服务器外网慢 / 限速 / 被墙，或本机有代理。
  - `remote-direct`：在服务器上执行 `curl -fL --retry 2 --connect-timeout 30 -o <path> <url>`（没有 `curl` 时用 `wget`；两者都没有则报错并提示改用 `local-relay`）；适合大文件 + 服务器带宽好。
  - 参数：`host?`、`url`（必填，http/https）、`remotePath`（必填，支持 `~`，相对 `defaultRemoteDir`）、`mode?`（`auto` / `local-relay` / `remote-direct`，默认 `auto`）、`timeoutSec?`（默认 600 秒）。
- **新配置 `preferLocalRelay`**（boolean，默认 `true`，`.volatile()`）：`ssh_fetch` 不传 `mode` 时的默认模式（`true` = 本机中转，`false` = 服务器直连）；设置页「默认行为」区有对应开关。
- 版本号 0.0.1 对应 `index.js` 的 `BUILD = '2026-10-21.2'`。

### Known limitations

- `ssh_fetch` 的 `remote-direct` 依赖服务器有 `curl` 或 `wget`；两者都没有时只能用 `local-relay`。
- `ssh_fetch` 的 `local-relay` 要求运行 dsh 的机器能访问该 URL，且下载期间占用本机临时磁盘（约文件大小）。

## [1.0.0] - 2026-10-21

首个公开版本：把「连 SSH 服务器」从每次临时写一个 Python(paramiko) 脚本，变成 dsh 内置的五个工具 + 一个服务器档案库 + 一张设置页。

### Added

- **五个工具**
  - `ssh_host`：服务器档案管理（`list` / `show` / `add` / `update` / `remove` / `password` / `test`），密码只写不读。
  - `ssh_exec`：在已保存的服务器上跑一条命令，返回 stdout / stderr / exitCode，输出按流截断并明确报告截断。
  - `ssh_upload` / `ssh_download`：SFTP 传输文件或整个目录树，缺失的目录自动创建；远端路径支持 `~` 与相对路径（相对 `defaultRemoteDir`，未配置时相对登录 home，`~` 按真实 home 展开）。
  - `ssh_job`：后台长任务（`start` / `status` / `log` / `stop` / `list`），`setsid nohup` 脱离会话，日志按字节偏移增量读取。
- **连接池**：每台服务器复用一条 SSH 连接（keepalive 10 秒）；服务器档案变化或连接断开时自动重连；每条连接最长保持 5 分钟，到期自动回收（`unref`，不挂住进程），下次调用透明重连；插件停用时统一关闭，不泄漏 sshd 会话。
- **后台任务**：远端 `<登录 home>/.dsh-ssh/jobs/<jobId>/`（绝对路径）下写 `run.sh` / `job.pid` / `job.exit` / `job.log`；状态完全靠文件判定，不需要 `pgrep` 或解析进程表。
- **服务器档案**：`<DSH_HOME>/dsh-ssh/servers.json`，原子写入、POSIX 权限 0600；只存描述与凭据引用，不存密码、私钥或口令。
- **两种密码后端**：有 dsh `credentials` 服务时写入凭据库；没有时降级到 `<DSH_HOME>/dsh-ssh/secrets.json`（AES-256-GCM，密钥由机器身份与 DSH_HOME 派生）。
- **设置页**：设置 → 插件 → SSH 服务器；服务器增删改、密码 / 私钥口令（只写不读）、测试连接、状态（版本 / DSH_HOME / servers.json / 密码后端 / 服务器数量）。Host 半通过自定义 RPC 通道 `/dsh-ssh` 提供数据。
- **全局挂载**：`cordis.patch.yml` 把本插件插在顶层，标准模式与创造模式都可以用。
- **配置项**：`defaultHost`、`maxOutputBytes`（默认 65536）、`connectTimeoutMs`（默认 15000），均声明为 `.volatile()`。

### Known limitations

- 远端只支持 POSIX shell（Linux / macOS）；Windows 远端（cmd / PowerShell）未验证，后台任务依赖 `bash`（以及尽可能用 `setsid`）。
- `ssh_exec` 超时只关闭 SSH 通道，**不会杀掉远端进程**；要真正停掉长任务请用 `ssh_job` 的 `stop`。
- 大目录逐文件传输较慢；建议先打包成一个归档再传，用 `ssh_exec` 解包。
- 符号链接：上传目录时跳过；下载目录时按普通文件处理，不保证链接语义。
- 远端 home 由登录 shell 探测（`printf %s "$HOME"`，按连接缓存）；若登录 shell 被限制导致探测失败，涉及 `~` / 相对路径的调用会报错，请改用绝对路径。
- 不支持交互式 TTY：需要现场输入的命令（编辑器、交互式确认）会挂到超时；请改用非交互参数（如 `-y`）。
- 服务器 host key 未做 pinning（`ssh2` 默认接受任意 host key），不防御中间人。
- 删除服务器不会清理凭据库里对应的密码引用。
- 后台任务的 `status` 依赖远端任务目录（`<登录 home>/.dsh-ssh/jobs/`）下的文件；机器重启后可能报 `unknown`（日志仍可读）。`stop` 只发 SIGTERM，不跟进 SIGKILL。
- 降级文件后端不是强安全边界：能读 `secrets.json` 的人也能重新派生密钥。它只防误读与备份泄露。


