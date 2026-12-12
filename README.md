# dsh-ssh

在 [DeepSeek Harness（dsh）](https://github.com/deepseek-ai/deepseek-harness) 里直接连 SSH 服务器：执行命令、上传下载文件、从 URL 取文件到服务器、跑后台长任务并读取日志。把过去「每连一次就临时写一个 Python(paramiko) 脚本」的流程换成一次工具调用——服务器档案存一次、密码存一次，之后在一条会话里就能走完「探环境 → 传数据 → 起训练 → 轮询日志 → 取回权重」。

在 `dsh-desktop-control` 已启用时，它还带一个**远程 Windows 桌面**组件：通过 SSH 操作另一台 Windows 电脑的真实桌面（截图看屏幕、鼠标点击拖拽、键盘输入、窗口聚焦、UI Automation），详见「远程 Windows 桌面」一节。

给谁用：需要在远程机器（Linux / macOS / Windows）上干活的人——租 GPU 训练机、跑评测、部署服务、在大盘上处理数据。工具挂在 Host 顶层而不是某个 agent preset 里，所以标准模式与创造模式都能用。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

## 加载方式

加载方式：按需（skill: `ssh-remote`；入口：`skill` 工具 / `/ssh-remote`；关闭：该行 config 设 `onDemand: false`）

远程桌面组件：按需（skill: `ssh-remote-desktop`；入口：`skill` 工具 / `/ssh-remote-desktop`；关闭：该行 config 设 `remoteDesktop: false`）

六个 `ssh_*` 工具默认不进模型工具表，模型加载 `ssh-remote` skill 后从下一个模型步出现；`onDemand: false` 恢复常驻。远程桌面的两个工具同理，由 `ssh-remote-desktop` skill 门控，并且**只在 `dsh-desktop-control` 已启用时**才可用。原因与细节见「按需加载」一节。

## 为什么需要它

租一台按小时计费的 GPU 服务器跑训练，过去在 agent 会话里是这样工作的：

1. 写一个 `connect.py`：`paramiko.SSHClient()`、自动接受 host key、把密码塞进脚本或命令行；
2. 再写一个 `upload.py` 传数据集；
3. 再写一个 `train.py` 起训练，然后每隔几分钟写一个 `poll.py` 去看日志；
4. 训练结束再写一个 `download.py` 把权重拉回来。

每一步都是一个临时文件，每个文件里都要重复一遍连接与认证，密码还经常出现在命令行里。机器换了、密码改了，这些脚本全部作废重写。

`dsh-ssh` 把上面每一步换成**一次工具调用**：服务器信息存一次（`ssh_host`），密码存一次（凭据库，不落进服务器档案），之后就能在会话里完成整条链路。

## 特性

| 能力 | 说明 |
|---|---|
| **六个工具** | `ssh_host`（服务器档案）、`ssh_exec`（执行命令）、`ssh_upload` / `ssh_download`（SFTP 文件与目录）、`ssh_fetch`（从 URL 取文件到服务器）、`ssh_job`（后台长任务） |
| **连接复用** | 每台服务器复用一条 SSH 连接（keepalive 10 秒），一次会话里几十次调用只付一次握手成本；服务器档案变化或连接断开时自动重连；连接在**最后一次调用结束**后空闲 5 分钟才回收（`unref`，不挂住进程），**正在执行的调用期间绝不回收**——大文件传输或慢命令跑多久都不会被空闲回收掐断，下次调用透明重连 |
| **大文件分片续传** | `ssh_upload` 对超过 `chunkSizeMB`（默认 256 MB）的文件按片上传、远端拼接、校验大小后再删片；中断后重跑同一条调用会跳过已传完的片，不用从 0 重来 |
| **后台长任务** | `setsid nohup` 启动（Windows 上改用计划任务），日志写在远端自己的文件里，按字节偏移增量读取——工具调用之间不需要保持连接，断线也不影响训练 |
| **Windows 远端** | 自动识别远端平台；Windows 上的命令走 PowerShell（UTF-8 输出、真实退出码），上传 / 下载 / 取文件 / 后台任务全部可用，`ssh_host test` 不会把 Windows 误报成连接失败。边界见「Windows 远端」一节 |
| **密码不进配置文件** | 服务器档案只有描述与凭据引用；密码存在 dsh 凭据库（没有该服务时降级为加密文件） |
| **设置页** | 设置 → 插件 → SSH 服务器：服务器增删改、密码输入、测试连接、状态 |
| **全局可用** | 插件行插在 Host 顶层，任何会话（标准 / 创造模式）都能调用 |
| **远程 Windows 桌面** | `dsh-desktop-control` 已启用时，可通过 SSH 操作另一台 Windows 电脑的真实桌面：`ssh_desktop_screen`（info / screenshot / windows / ui_dump）与 `ssh_desktop_action`（focus / move / click / drag / scroll / key / text / sequence / ui_invoke / ui_set_value）。复用对方的桌面代理脚本，不自带第二套桌面实现 |
| **按需加载** | 六个工具默认不进模型工具表（每请求省下约两万字符 schema），模型加载 `ssh-remote` skill 后从下一步出现；`onDemand: false` 恢复常驻；远程桌面两个工具由 `ssh-remote-desktop` skill 单独门控 |

## 安装

### 前置

- DeepSeek Harness 桌面版（Host 插件形态，依赖 `tools` 服务；`settings` / `credentials` / `connection` / `webServer` 都是可选的，缺了会降级而不是崩）；
- Node.js >= 20。

### 方式一：从本地目录安装（推荐）

命令形式是 `dsh plugin [--profile <profile>] add <目录路径>`：

```bash
dsh plugin --profile desktop add "<本仓库的绝对路径>"
```

`desktop` 换成你的 profile 名（桌面版主 profile 通常就是 `desktop`）。在 GUI 里等价的做法是让 dsh 调用：

```text
plugin_manager install_bundle <dsh-ssh 目录的绝对路径>
```

### 方式二：手动 link

1. 在 profile 的 `package.json` 的 `dependencies` 里加 `"dsh-ssh": "link:<本仓库绝对路径>"`；
2. 把 `dsh-ssh` 加进同一个 `package.json` 的 `dsh.profile.bundles` 数组；
3. 在 profile 目录运行一次 `npm install`；
4. 重启 dsh。

### ⚠️ 装完必须补一次依赖安装

这个插件**有真实运行时依赖**：`ssh2`（SSH/SFTP 协议实现）与 `@deepseek-ai/schemastery`（声明 `Config` schema）。`dsh plugin add` 用 `link:` 方式把本包挂进 profile，**不会**替被链接的包安装它自己的依赖；而 `@deepseek-ai/*` 在 profile 目录下也解析不到。所以装完必须进插件目录跑一次：

```bash
cd "<本仓库的绝对路径>"
npm install
```

仓库随附 `package-lock.json`，装到的版本是确定的。

漏掉这一步的症状：

| 缺的依赖 | 现象 |
|---|---|
| `@deepseek-ai/schemastery` | 插件整行不激活（启动日志里 `Cannot find module '@deepseek-ai/schemastery'`），设置页也不出现 |
| `ssh2` | 插件能激活，但第一次调用工具时报 `dsh-ssh: the ssh2 dependency is not installed...` |

装好后打开「设置 → 插件」，应能看到「SSH 服务器」卡片；也可以在新会话里让模型调用 `ssh_host action="list"`，返回「还没有保存任何服务器」即表示插件已正常工作。

## 快速开始

1. **添加服务器**：打开「设置 → 插件 → SSH 服务器」，点「添加服务器」填名称、地址、端口（默认 22）、用户、认证方式与密码；或者直接让模型调用：

   ```text
   ssh_host action="add" name="gpu" host="192.0.2.10" user="root" auth="password" password="<你的密码>" note="AutoDL GPU 训练机" defaultRemoteDir="/root/autodl-tmp"
   ```

   > 密码优先在设置页输入：从设置页输入的密码不会出现在会话记录里；而写在工具参数里的 `password` 会留在会话日志中（见「安全说明」）。

2. **验证连通**：

   ```text
   ssh_host action="test" name="gpu"
   ```

   返回主机名、内核、运行时长与握手延迟。

3. **跑第一条命令**：

   ```text
   ssh_exec host="gpu" command="nvidia-smi"
   ```

到这里就完成了从「写脚本」到「用工具」的切换。

## 按需加载：工具什么时候出现

八个 `ssh_*` 工具**平时不在模型工具表里**。模型加载插件自带的 `ssh-remote` skill 后，工具从**下一个模型步**才出现。

- **为什么**：八个工具的 schema 加起来约 **两万字符**，每次请求都带；而「连另一台机器」是情境型能力，多数回合根本用不到。DSH 没有插件级的常驻/按需开关，做法是把工具放进一层「按 Agent 可见」的注册表（`ctx.tools.include(view)`，官方 `AgentToolRegistry` 同款语义）。
- **怎么触发**：模型用 `skill` 工具加载 `ssh-remote`，或用户在输入框 `/ssh-remote`。另外 resume / fork 之后，请求头里已经声明过本插件工具（说明上一段对话正在用它）也算已激活。
- **自带技能**：`lib/skill.mjs` + `lib/skill-content.md` 通过 `ctx.skills.register()` 注册，内容是一份使用说明书——`ssh_host` 先建档（密码进凭据库、不要在会话里贴）→ `ssh_exec` 跑单命令 / `ssh_upload` · `ssh_download` 传文件 / `ssh_job` 跑长任务，以及 `ssh_fetch` 的 `local-relay` 与 `remote-direct` 该选哪个、什么时候**不该**用本工具集；要让 `git` / `rsync` / `git-annex` 这类外部程序也能走 SSH，先用 `ssh_setup action="apply"`。
- **想恢复常驻**：把该行 config 的 `onDemand` 设成 `false`：

  ```yaml
  - id: dsh-ssh
    name: 'dsh-ssh'
    config:
      defaultHost: ''
      maxOutputBytes: 65536
      connectTimeoutMs: 15000
      preferLocalRelay: true
      onDemand: false
  ```

  然后在「设置 → 插件」里把本插件**禁用再启用**（或重启 dsh）——可见性层在**插件加载时**建立，它不是 volatile，改值不会在下一次工具调用就生效。
- **fail-open 边界**：该模式里 agent 看不到 `skill` 工具时（`minimal` 等）**不门控**，八个工具保持常驻（判据是 `ctx.tools.get('skill', agent)`，不是宿主平面的 `ctx.get('skills')`——后者在 web 组合里看不到 preset 内注册的 skill 服务）。
- **已知边界**：工具出现在「下一个模型步」而不是「同一步」，所以加载完技能的那一步很可能还调不到 `ssh_*`；技能正文里已经写明这一点，不要把它当成能力缺失。PTC 模式下请求头只记 `run_code`，恢复/分叉后需要在会话里重新加载一次技能。
- **远程桌面的两个工具是第二组**：它们由 `ssh-remote-desktop` 门控（加载 `ssh-remote` **不会**顺带放出它们），并且在 `dsh-desktop-control` 被禁用时隐藏（可见性层订阅注册表变化，前置插件一停用就重算）。组件未安装 `dsh-desktop-control` 时整组不挂这一层，插件其余部分照常工作。

## 工具参考

以下工具名、参数名与默认值都与实现（`lib/tools.mjs`）一致。

`host` 参数的语义在所有工具里相同：**已保存服务器的名字**（不是 IP 地址）。不传 `host` 时按这个顺序解析：配置的 `defaultHost`（存在该名字才算）→ 只有一台服务器时用它 → 否则报错，要求显式传 `host`。

### `ssh_host` — 服务器档案管理

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `list` \| `show` \| `add` \| `update` \| `remove` \| `password` \| `test` | 否 | `list` | 要做什么 |
| `name` | string | 除 `list` 外都必填 | — | 服务器名：字母/数字开头，允许 `.` `_` `-`，最长 64 字符；`update` 时它是**定位**用的旧名 |
| `renameTo` | string | 否 | — | `update` 专用：把服务器改成这个新名字（已保存的密码/口令随档案保留，不需要重新输入） |
| `starred` | boolean | 否 | `true` | `star` 专用：`true` 标星（保留、跳过健康检查），`false` 取消标星 |
| `host` | string | `add` 必填；`update` 可省 | — | 主机名或 IP |
| `port` | number | 否 | `22` | 1–65535 |
| `user` | string | `add` 必填；`update` 可省 | — | 登录用户 |
| `auth` | `password` \| `key` | 否 | `password` | 认证方式 |
| `password` | string | 否 | — | 登录密码，写入凭据库；**会留在会话记录里** |
| `privateKeyPath` | string | `auth="key"` 时必填 | — | 本地私钥文件路径 |
| `passphrase` | string | 否 | — | 私钥口令，写入凭据库（仅 `add` / `update` 时可传） |
| `note` | string | 否 | `""` | 备注，最长 2000 字符 |
| `defaultRemoteDir` | string | 否 | `""` | 相对远端路径的基准目录，例如 `/root/autodl-tmp` |

各 `action` 的作用：

| action | 作用 |
|---|---|
| `list` | 列出所有服务器，并标出每台密码是否已配置 |
| `show` | 显示一台服务器的详情 |
| `add` | 新建服务器；名字已存在会报错，要求改用 `update` |
| `update` | 修改已有服务器的字段（只改传入的字段；`name` 定位旧档案；带 `renameTo` 时改名） |
| `star` | 标星 / 取消标星（`starred`，默认 `true`）：标星的服务器不参与健康检查、不会被自动删除 |
| `remove` | 删除服务器档案（不会清理凭据库里对应的密码引用） |
| `password` | 写入 / 替换登录密码（仅 `auth="password"` 的服务器） |
| `test` | 连接并执行探测命令，返回主机名 / 内核 / 运行时长 / 延迟 |

**改名**（`update` + `renameTo`，或设置页「编辑服务器」里改名称）会换掉 `servers.json` 的键，但档案里的凭据引用（`passwordRef` / `passphraseRef`）是持久化字段、不按名字推导，所以**已保存的密码/口令不会丢**，改完直接可用新名字连接；连接池里旧名字的连接会断开，下次调用按新档案重连。目标名已被占用会报错、非法名会被拒绝。配置里的 `defaultHost` **不会自动改**：如果默认服务器正好是旧名，工具返回会提示去改，设置页「默认服务器」下拉会显示旧名「已不存在」。

### `ssh_exec` — 执行一条命令

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `host` | string | 否 | — | 服务器名；有 `defaultHost` 或只有一台服务器时可省 |
| `command` | string | **是** | — | 命令：Linux/macOS 按 POSIX shell（bash/sh）写，Windows 按 PowerShell 写（平台自动识别） |
| `cwd` | string | 否 | — | 先 `cd` 到这个目录再执行；`~` 与相对路径相对登录 home |
| `timeoutSec` | number | 否 | `120` | 超时后关闭通道；**远端进程可能继续运行** |
| `maxOutputBytes` | number | 否 | 配置值（`65536`） | 输出上限，**stdout / stderr 各自**截断到此值 |

返回：`stdout`、`stderr`、`exitCode`、`signal`、`timedOut`、`durationMs`，以及 `stdoutBytes` / `stderrBytes`（截断前的总量）和 `stdoutTruncated` / `stderrTruncated`。`ok` 只有在退出码为 0 且未超时的时候才是 `true`；退出码未知时 `exitCode` 为 `-1`。

适合：探环境（`nvidia-smi`、`df -h`、`ps aux`）、装包、编译、一次性脚本。**不要**用它跑会超出一次调用的训练或长下载——用 `ssh_job`。

`cwd` 的 `~`、`~/` 与相对路径都按登录 home 解析（每条连接探测一次 `$HOME` 并缓存）。这与 `ssh_upload` / `ssh_download` 的 `remotePath` 不同：后者的相对路径以 `defaultRemoteDir` 为基准，未配置时才落到登录 home。

**Windows 远端**（默认 shell 是 cmd 或 PowerShell 都行）：命令在 PowerShell 里执行，输出统一为 UTF-8、中文不再乱码，退出码取自原生命令（`cmd /c exit 7` 得到 7；纯 PowerShell cmdlet 的非终止错误不改变退出码，这是 PowerShell 语义）。单条命令约 **1900 字符上限**（OpenSSH 默认 cmd shell 的 8191 命令行限制 + 包装开销）；更长的脚本请先用 `ssh_upload` 传 `.ps1`，再 `ssh_exec command="powershell -File C:\path\script.ps1"`。详见「Windows 远端」一节。

### `ssh_upload` — 上传文件或目录

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `host` | string | 否 | — | 服务器名（规则同上） |
| `localPath` | string | **是** | — | 本地文件或目录的绝对路径 |
| `remotePath` | string | **是** | — | 远端目标路径；相对路径基于 `defaultRemoteDir`（为空时相对登录 home），支持 `~` |
| `chunkSizeMB` | number | 否 | `256` | 单个文件超过它时按片上传（`0` = 不分片，单流传输） |

目录会递归传输，结构按原样重建；**远端 `remotePath` 就是目标目录本身**，本地目录的*内容*放进它里面（不会再套一层同名目录）。缺失的远端目录会自动创建。符号链接跳过。`~` / `~/` 按真实登录 home 展开。

**分片上传（大文件默认走这条路）**：文件超过 `chunkSizeMB` 时，按 `<目标>.dsh-ssh-part-0001` … 逐片上传，全部到齐后在远端拼接成目标文件，**校验远端大小与本地一致**后才删除分片。

- **可续传**：任一步失败（断网、超时、拼接失败）都会保留已传分片，错误信息写明"分片保留、重跑同一调用会从断点续传"。重跑时已存在且大小正确的分片直接跳过。
- **幂等**：目标文件已完整（大小与本地一致）时，同一条调用是空操作，不会重传。
- **磁盘开销**：拼接需要分片与目标同时存在，远端需约 **2 倍文件大小**的空闲空间，拼接成功后分片自动删除。
- **平台**：POSIX 用 `cat` 拼接；Windows 远端用 PowerShell（`[System.IO.File]` 流式追加），不依赖 `cat`。

**传输期间连接不会被空闲回收**：一次上传可能跑很多分钟，连接池在这段时间里不会关闭连接。单次调用的兜底上限是 60 分钟（到点由运行时中止并返回超时错误，而不是让会话挂住）；连接中途断开（网络中断、远端重启）会立即返回可读错误，不会留下一个永远等不到结果的调用。远端已写入的部分文件不会自动删除，重试前先核对远端大小。

### `ssh_download` — 下载文件或目录

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `host` | string | 否 | — | 服务器名（规则同上） |
| `remotePath` | string | **是** | — | 远端文件或目录路径；相对路径基于 `defaultRemoteDir`（为空时相对登录 home），支持 `~` |
| `localPath` | string | **是** | — | 本地目标绝对路径 |

目录同样递归下载，远端目录的内容放到 `localPath` 下；缺失的本地目录会自动创建。`~` / `~/` 按真实登录 home 展开。连接生命周期与 `ssh_upload` 相同：传输期间不被空闲回收，断链/超时立即返回错误。

### `ssh_fetch` — 从 URL 取文件到服务器

把 `url` 指向的文件放到服务器上的 `remotePath`。这是把数据集、模型权重、checkpoint 弄上机器的最短路径（不用先下载到本机再手动上传）。两种传输模式：

| 模式 | 行为 | 适合 |
|---|---|---|
| `local-relay`（默认，当 `preferLocalRelay=true`） | 在**运行 dsh 的机器**上流式下载到临时文件，再经 SFTP 上传到 `remotePath`，结束后清理临时文件 | 服务器外网慢 / 限速 / 被墙，或本机有代理而服务器没有；要求本机能访问该 URL，且下载期间占用本机临时磁盘 |
| `remote-direct` | 在**服务器**上执行 `curl -fL --retry 2 --connect-timeout 30 -o <path> <url>`；没有 `curl` 时用 `wget`；两者都没有则报错并提示改用 `local-relay`（Windows 远端依次尝试 `curl.exe`、`wget.exe`、PowerShell `Invoke-WebRequest`） | 文件大、服务器带宽好、不想占本机磁盘/带宽 |

`mode` 不传或传 `auto` 时，用插件设置 `preferLocalRelay` 决定默认模式；返回的 `mode` 是**实际生效**的模式（不会是 `auto`）。传了枚举外的值会直接报错——当前 dsh 运行时不会在工具执行前拦截参数枚举，所以非法值若不显式拒绝就会被静默忽略。

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `host` | string | 否 | — | 服务器名（规则同上） |
| `url` | string | **是** | — | 要取的文件 URL，必须是 `http(s)://` 绝对地址 |
| `remotePath` | string | **是** | — | 远端目标文件路径；相对路径基于 `defaultRemoteDir`（为空时相对登录 home），支持 `~` |
| `mode` | `auto` \| `local-relay` \| `remote-direct` | 否 | `auto` | 传输方式；`auto` 跟随 `preferLocalRelay` |
| `timeoutSec` | number | 否 | `600` | 整个操作的超时预算（约束本机下载与服务器端下载命令；SFTP 上传阶段不单独计时） |

返回：`ok`、`host`、`target`、`url`、`remotePath`、`mode`、`bytes`、`durationMs`、`summary`。

示例（`defaultRemoteDir="/root/autodl-tmp"` 时，三条示例的 `weights.pt` 都落到 `/root/autodl-tmp/weights.pt`）：

```text
# 默认：本机下载后上传（服务器外网受限时最稳）
ssh_fetch host="gpu" url="https://example.com/models/weights.pt" remotePath="weights.pt"

# 显式本机中转
ssh_fetch host="gpu" url="https://example.com/models/weights.pt" remotePath="weights.pt" mode="local-relay"

# 服务器带宽好、文件大：让服务器自己下载
ssh_fetch host="gpu" url="https://example.com/models/weights.pt" remotePath="weights.pt" mode="remote-direct"
```

> 什么时候用哪种：服务器外网慢 / 被墙 / 没有直连 → `local-relay`（默认）；文件大、服务器带宽好、本机磁盘或出口紧张 → `remote-direct`。大文件下载后要解压/校验的，接着用 `ssh_exec` 处理即可。

### `ssh_job` — 后台长任务

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `start` \| `status` \| `log` \| `stop` \| `list` | 否 | `list` | 要做什么 |
| `host` | string | 否 | — | 服务器名（规则同上） |
| `jobId` | string | `status` / `log` / `stop` 必填 | — | `start` 返回的任务 id |
| `command` | string | `start` 必填 | — | 要跑的 shell 命令 |
| `label` | string | 否 | — | 短标签，用来生成可读的 jobId（如 `train`） |
| `cwd` | string | 否 | 远端 `$HOME` | 启动前先 `cd` 到这里；支持 `~` 与相对路径（相对登录 home） |
| `offset` | number | 否 | `0` | `log` 的字节偏移；用上一次返回的 `nextOffset` |
| `maxBytes` | number | 否 | 配置值（`65536`） | `log` 单次返回的最大字节数 |

各 `action` 的作用：

| action | 作用 |
|---|---|
| `start` | 上传启动脚本、后台启动（POSIX：`setsid nohup`；Windows：计划任务），返回 `jobId` / `dir` / `pid` / `logFile` / `startedAt` |
| `status` | 从远端文件判定 `running` / `exited` / `unknown`，返回 `exitCode`、`pid`、`logBytes`（不适用 / 未知时为 `-1`） |
| `log` | 从 `offset` 起读至多 `maxBytes` 字节，返回 `chunk`、`totalBytes`、`nextOffset`、`truncated` |
| `stop` | POSIX：向任务进程组发送 SIGTERM（`setsid` 不可用时退化为对单个 PID 发送）；Windows：结束进程树并删除计划任务 |
| `list` | 列出该服务器上由 dsh-ssh 启动的任务，新的在前 |

任务目录在远端 `<登录 home>/.dsh-ssh/jobs/<jobId>/`（绝对路径，例如 root 用户是 `/root/.dsh-ssh/jobs/<jobId>/`，Windows 是 `C:\Users\<user>\.dsh-ssh\jobs\<jobId>\`），里面有 `run.sh` / `job.ps1`、`job.pid`、`job.exit`、`job.log`。状态完全靠这些文件判定，所以机器上的其他进程与它无关，也不用 `pgrep`。jobId 形如 `train-20261021153000-ab12cd`（`label` 小写后 + 时间戳 + 随机串）。

**Windows 上的后台任务**：脚本通过**计划任务**启动（`Start-Process` 的子进程会随 SSH 会话被系统杀掉，计划任务不会），所以 SSH 断开后任务继续跑。注册时使用 **S4U 主体**（`-LogonType S4U`，不需要保存密码，也不要求该用户当前有交互式登录会话——这正是无头 SSH 主机的常态）。任务以 **Normal 优先级**运行：`-Priority 4` + 脚本启动后先把自身优先级抬到 `Normal` 再拉起子进程（子进程继承）。Windows 计划任务的默认优先级是 `BelowNormal`（`-Priority 7`），在同时跑着 Normal 级进程的机器上会几乎分不到 CPU，长任务的导入/训练因此可能长时间没有进展、看起来像卡死；`ssh_exec` 所在的登录会话本来就是 Normal，两者因此保持一致。任务脚本写完退出码后会**自行删除计划任务注册**（运行中的任务实例不受影响），所以不会被轮询的已完成任务也不会留下任务注册；`stop` 会结束进程树、把 `job.exit` 记为 `143`（仅在确实杀掉进程时；任务本来就已结束则不会伪报 143）并删除计划任务，`status` / `list` 还会兜底清扫崩溃任务的注册。若任务注册成功但脚本没回 PID（例如计划任务起不来），`ssh_job start` 会直接报错并带上 Task Scheduler 的 state / LastTaskResult，而不是返回一个永远 `unknown` 的幻影 job。

### `ssh_setup` — 让外部工具（git / rsync / git-annex）能用这台服务器

本插件的 `ssh_*` 工具用自带的 SSH 客户端 + 凭据库里的密码，**不需要**本机 OpenSSH。但
`git`、`rsync`、`git-annex`、`scp` 这些程序只认本机 OpenSSH 的密钥与配置，它们读不到插件
凭据库。`ssh_setup` 就是把这条鸿沟一次填平：

| action | 作用 |
|---|---|
| `status` | 只读：本地密钥在不在、远端是否已授权、`~/.ssh/known_hosts` 有没有这台机、`~/.ssh/config` 有没有别名 |
| `apply` | 一次做完五步：生成 `~/.ssh/dsh_<服务器>_ed25519` → 幂等追加到远端 `~/.ssh/authorized_keys`（顺带修正 700/600 权限）→ 抓服务器主机键写进 `~/.ssh/known_hosts` → 写 `~/.ssh/config` 的 `Host <别名>` 块 → 把档案切到密钥认证，**并用新密钥重连验证** |
| `revoke` | 反向清理：删远端该公钥行、删 config 块、删 known_hosts 行（`keepKnownHosts: true` 可保留）；`revertProfile: true` 把档案切回密码 |
| `list` | 列远端 `authorized_keys`（类型 / 注释 / `SHA256:` 指纹） |

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | `status` \| `apply` \| `revoke` \| `list` | 否 | `status` | 要做什么 |
| `server` | string | 否 | — | 服务器名（规则同其它工具） |
| `alias` | string | 否 | 服务器名 | 写进 `~/.ssh/config` 的别名，也是 git URL 里的主机名 |
| `keyPath` | string | 否 | `~/.ssh/dsh_<server>_ed25519` | 本地私钥路径 |
| `overwrite` | boolean | 否 | `false` | `apply` 时重新生成密钥（覆盖旧的） |
| `keepKnownHosts` | boolean | 否 | `false` | `revoke` 时保留 known_hosts 条目 |
| `revertProfile` | boolean | 否 | `false` | `revoke` 时把档案切回密码认证 |

`apply` 之后，外部程序可以直接用别名：

```text
ssh nas
git clone ssh://nas/vol1/repos/project.git
rsync -av ./data/ nas:/vol1/data/          # 需本机装 rsync
git annex initremote nas type=rsync rsyncurl=ssh://nas/vol1/annex encryption=none
```

几点说明：

- 密钥用 `ssh2` 自带的生成器，**不依赖外部 `ssh-keygen`**；私钥以 `0600` 落盘、公钥 `0644`。
- `~/.ssh/config` 与 `known_hosts` 一律以 **UTF-8 无 BOM** 写入（带 BOM 会让 ssh 报
  `Bad configuration option`）。
- 幂等：重复 `apply` 不会重复写密钥、不会重复追加 `authorized_keys`、不会重复写 config 块。
- 只改目标别名的 `Host` 块，其它主机配置原样保留。

### 输出、截断与失败

- 工具失败不抛异常，返回 `ok: false` 加一段可读的 `summary`（模型能直接读懂并重试）。
- `ssh_exec` 的输出是「保留头部、尾部截断」，并明确报告被截断；需要完整输出时，把命令重定向到远端文件再用 `ssh_download` 取回，或改用 `ssh_job`。
- `ssh_job` 的日志永远是增量读取：把上一次的 `nextOffset` 传给下一次 `offset` 即可。

## 典型场景：AutoDL 上的训练闭环

下面是一条会话里从零到取回权重的完整流程（地址与密码是示例值，换成你自己的）：

```text
# 1. 存服务器（也可以从设置页添加）
ssh_host action="add" name="gpu" host="192.0.2.10" user="root" auth="password" password="<你的密码>" note="AutoDL GPU 训练机" defaultRemoteDir="/root/autodl-tmp"

# 2. 验证连通
ssh_host action="test" name="gpu"

# 3. 探环境
ssh_exec host="gpu" command="nvidia-smi"
ssh_exec host="gpu" command="python -V && df -h /root/autodl-tmp"

# 4. 传本地数据集：本地目录的内容放进远端目标目录
ssh_upload host="gpu" localPath="D:\\datasets\\coco128" remotePath="/root/autodl-tmp/data/coco128"

# 5. 从 URL 直接取预训练权重到服务器（默认本机中转；服务器外网好时也可 mode="remote-direct"）
ssh_fetch host="gpu" url="https://example.com/models/yolo11n.pt" remotePath="/root/autodl-tmp/weights/yolo11n.pt"

# 6. 起训练：后台任务，调用立即返回
ssh_job action="start" host="gpu" label="train" command="python /root/autodl-tmp/code/train.py --data /root/autodl-tmp/data/coco128 --weights /root/autodl-tmp/weights/yolo11n.pt --epochs 50"

# 7. 轮询状态与日志（jobId 用 start 返回的值）
ssh_job action="status" host="gpu" jobId="train-20261021153000-ab12cd"
ssh_job action="log" host="gpu" jobId="train-20261021153000-ab12cd" offset=0
ssh_job action="log" host="gpu" jobId="train-20261021153000-ab12cd" offset=<上一次返回的 nextOffset>

# 8. 取回权重
ssh_download host="gpu" remotePath="runs/best.pt" localPath="D:\\runs\\best.pt"
```

踩坑提示：

- 第 4 步如果数据集很大（几万个小文件），**先打包再传**会快得多：本机 `tar` 出一个归档 → `ssh_upload` 传归档 → `ssh_exec` 在远端解开。
- 第 5 步的 `ssh_fetch`：服务器外网慢 / 被墙 / 没有直连时用默认的 `local-relay`（本机下载后上传）；文件大、服务器带宽好时用 `mode="remote-direct"` 让服务器自己下。
- 第 6 步的命令要写成非交互式（加 `-y` / `--yes` 之类），否则需要 TTY 的程序会一直等到超时。
- 训练脚本自己也要把 checkpoint 落到 `defaultRemoteDir` 下面，第 8 步的相对路径才找得到。

## 配置项

插件行在 `cordis.patch.yml` 里带这些配置项：

| 字段 | 默认值 | 范围 | 说明 | 生效时机 |
|---|---|---|---|---|
| `defaultHost` | `""` | — | 工具没传 `host` 时默认用哪台服务器；空串表示必须显式指定 | 下一次工具调用 |
| `maxOutputBytes` | `65536` | 1024–1048576 | `ssh_exec` 的单流输出上限，也是 `ssh_job log` 的默认 `maxBytes` | 下一次工具调用 |
| `connectTimeoutMs` | `15000` | 1000–120000 | 建立 SSH 连接的超时 | 下一次连接（每次连接前从配置同步到连接池） |
| `staleCheckHours` | `6` | 0–168 | 未标星服务器的健康探测间隔（小时）。`0` = 不探测；标星服务器完全不参与 | 下一轮（每轮结束后按当前值重新排期） |
| `staleDeleteDays` | `30` | 0–365 | 未标星服务器连续连不上多少天后自动删除档案。`0` = 只记录不删除；删除前写备份 | 下一轮 |
| `hostKeyPolicy` | `accept-new` | off / accept-new / strict | 主机键校验策略：`accept-new` = 未知主机写进 `known_hosts` 后放行、已知主机换键则拒绝；`strict` = 未知主机也拒绝；`off` = 不校验 | 下一次连接 |
| `knownHostsFile` | `""` | — | `known_hosts` 路径；留空 = `~/.ssh/known_hosts`（与 OpenSSH 共用） | 下一次连接 |
| `downloadBackend` | `auto` | auto/curl/fetch | 本机下载用什么：`auto` = 有 curl 用 curl（可走系统代理），否则 fetch；`fetch` 强制内置下载器 | 下一次本机下载 |
| `localPython` | `''` | — | `ssh_deps` 在本机 `pip download` 用的 Python；留空自动挑（DSH 自带 runtime Python → PATH） | 下一次 `ssh_deps` |
| `systemProxy` | `true` | — | 本机下载是否使用系统代理（Windows 系统代理在注册表里，插件会读取 `ProxyEnable`/`ProxyServer`） | 下一次本机下载 |
| `proxyUrl` | `''` | — | 手动指定代理（优先于系统代理探测），例如 `http://127.0.0.1:7890` | 下一次本机下载 |
| `localRelayFloorKBps` | `256` | 0–1000000 | `ssh_fetch` 本地中转时，本机下载低于该速度（KB/s）且文件 ≥512KB 就自动回退服务器直连；`0` = 永不回退 | 下一次 `ssh_fetch` |
| `preferLocalRelay` | `true` | — | `ssh_fetch` 不传 `mode` 时的默认模式：`true` = 本机下载后上传（`local-relay`），`false` = 服务器直接下载（`remote-direct`） | 下一次 `ssh_fetch` 调用 |
| `onDemand` | `true` | — | 八个 `ssh_*` 工具是否按需加载：`true` = 加载 `ssh-remote` skill 后才出现，`false` = 常驻 | **下一次插件加载**（禁用再启用 / 重启），不是下一次工具调用 |
| `remoteDesktop` | `true` | — | 是否注册远程桌面组件（两个 `ssh_desktop_*` 工具 + `ssh-remote-desktop` skill）。`false` 时整组不注册 | **下一次插件加载** |
| `remoteDesktopControlDir` | `""` | — | 显式指定 `dsh-desktop-control` 包目录；空串 = 从运行中的 profile / `process.argv` / 扫描 `profiles/*` 自动定位 | **下一次插件加载** |
| `remoteDesktopTimeoutMs` | `60000` | 5000–300000 | 单次远程桌面操作的超时（含远端代理启动；`sequence` 含 `wait` 时注意放大） | 下一次调用 |
| `remoteDesktopScreenshotMaxWidth` | `1600` | 0–8192 | `screenshot` 的默认输出最大宽度；`0` = 不缩放（图内像素 = 物理像素） | 下一次截图 |
| `remoteDesktopIndicator` | `false` | — | 远端代理是否闪「dsh 正在操作桌面」指示器（同时注册 Ctrl+Alt+F12 急停热键）。一次性进程每次动作都会闪，默认关 | **下一次插件加载**（决定安装的启动器文本） |

要改的话，在你自己的 profile `cordis.patch.yml` 里按行 id 定向覆盖。**注意 id 定向 patch 会整体替换 `config`，不做深合并**，所以全部字段要写全：

```yaml
- id: dsh-ssh
  name: 'dsh-ssh'
  config:
    defaultHost: gpu
    maxOutputBytes: 131072
    connectTimeoutMs: 30000
    staleCheckHours: 6
    staleDeleteDays: 30
    preferLocalRelay: true
    onDemand: true
    remoteDesktop: true
    remoteDesktopControlDir: ''
    remoteDesktopTimeoutMs: 90000
    remoteDesktopScreenshotMaxWidth: 0
    remoteDesktopIndicator: false
```

改完在「设置 → 插件」里把本插件禁用再启用（或重启 dsh），让 Loader 重新读取 patch。`defaultHost` / `maxOutputBytes` / `connectTimeoutMs` / `staleCheckHours` / `staleDeleteDays` 以及三个 `remoteDesktop*` 运行参数都是 volatile：配置一旦读入，之后的工具调用 / 连接 / 健康检查轮次立即使用新值（`connectTimeoutMs` 在每次连接前同步到连接池，健康检查间隔在每轮结束时重读），不需要为了改值再重载。`preferLocalRelay` 也可以在设置页的「默认行为」区直接开关。**`onDemand`、`remoteDesktop`、`remoteDesktopControlDir`、`remoteDesktopIndicator` 例外**：它们决定的是「注册什么 / 安装什么」，只在插件加载时读一次。

## 星标与失效清理

服务器档案会越攒越多。「要留的标星，其余交给定期健康检查」：只对**未标星**的服务器定期探测连接，连续连不上的会被自动清理；标星的既不检查，也不会因为连不上被删除。

### 规则

| 项 | 规则 |
|---|---|
| 检查范围 | **只探测未标星的服务器**。标星的完全不参与：不检查、不会被自动删除（设置页 ★，或 `ssh_host action="star"`） |
| 检查频率 | `staleCheckHours`，默认 **6 小时**，可设 **0–168**（`0` = 关闭探测）。每轮结束后按当前配置重新排期，改设置从**下一轮**开始生效；插件加载后先等 60 秒再跑第一轮（不拖慢启动） |
| n（删除阈值） | `staleDeleteDays`，默认 **30 天**，可设 **0–365**（`0` = 只记录、永不删除） |
| n 从何时起算 | **最近一次成功连接之后的第一次失败**。期间任何一次成功都清零重算；**改连接身份**（host / port / user / auth / 私钥 / 密码）或**切换星标**也会清零（新目标/新凭据还没有失败记录）；改名、插件重启不清零（健康簿随档案迁移） |
| 什么算连接失败 | **建立一条已认证的 SSH 连接失败**（不可达 / 超时 / DNS / 连接被重置）。探测不跑远端命令，所以「能连上但 shell 坏」不算失败；**本地/配置问题不计入**：未存密码、私钥读不到、主机键被拒只会记录原因（`show` 里显示「检查未完成」），不会推进删除计时 |
| 单次还是连续 | **连续失败**：一个失败连续段（这段里没有任何一次成功）满 n 天才删。单次抖动不会删 |
| 删除前确认/备份 | 后台无法弹确认框，所以**默认带备份**：删除前把完整档案追加到 `<DSH_HOME>/dsh-ssh/removed-servers.jsonl`（`removedAt`、原因、profile；不含密码）。不想自动删就把 `staleDeleteDays` 设 `0` |
| 日志/通知 | 每轮写 Host 日志：探测汇总，以及每次自动删除（带备份路径）。`ssh_host list` 的「星」列 / 失效提示与 `ssh_host show` 的星标、健康段，以及设置页每行的「自…起连不上（N 天）· 最近错误」都能看到状态 |
| 新加的服务器 | 下一轮被探测；首次失败才开始计时，所以刚加的机器不会立刻进入删除倒计时；同名重加会丢弃残留的旧失败记录 |

**升级/首次启用时的行为**：健康记录是本功能引入后才有的，所以已有档案的第一条失败记录从启用后的第一次探测开始，**不会因为「历史上离线很久」而立刻被删**；要完全关掉自动删除就把 `staleDeleteDays` 设 `0`（此时只记录、不删除）。

### 数据与恢复

- 健康状态在 `<DSH_HOME>/dsh-ssh/health.json`，与 `servers.json` 分开：探测每轮只写健康簿，不会和用户/设置页的编辑互相覆盖。
- 自动删除**不删密码**：密码在凭据库，档案里只有凭据引用。恢复方式是按 `removed-servers.jsonl` 里的 profile 重新 `ssh_host action="add"`（同名服务器会复用原来的密码）。
- 审计入口：Host 日志里的 `dsh-ssh: 自动删除连续 N 天无法连接的未标星服务器 …`，以及 `removed-servers.jsonl`。

### 常用操作

```text
ssh_host action="star"  name="gpu"                    # 标星：长期保留，跳过检查
ssh_host action="star"  name="temp" starred=false     # 取消标星：重新参与检查
ssh_host action="list"                                # 星列 + 谁正在失效
ssh_host action="show"  name="gpu"                    # 星标 + 健康详情
```

## 服务器档案与密码存储

两个文件都在 dsh home 下（`DSH_HOME` 环境变量优先，否则 `~/.dsh`；Windows 上是 `%USERPROFILE%\.dsh`）：

```text
<DSH_HOME>/dsh-ssh/servers.json   # 服务器档案：只有描述，没有密码
<DSH_HOME>/dsh-ssh/secrets.json   # 仅在缺少 credentials 服务时才创建：AES-256-GCM 加密的密码
```

`servers.json` 的结构如下（**不含任何密码、私钥或口令**）：

```json
{
  "version": 1,
  "servers": {
    "gpu": {
      "name": "gpu",
      "host": "192.0.2.10",
      "port": 22,
      "user": "root",
      "auth": "password",
      "note": "AutoDL GPU 训练机",
      "defaultRemoteDir": "/root/autodl-tmp",
      "createdAt": "<创建时间 ISO 8601>",
      "updatedAt": "<最后修改时间 ISO 8601>",
      "passwordRef": "DSH_SSH_GPU_PASSWORD"
    }
  }
}
```

它写入时是原子写（临时文件 + rename），POSIX 上文件权限 0600、目录 0700。

**每种信息存在哪：**

| 信息 | 位置 |
|---|---|
| 地址 / 端口 / 用户 / 认证方式 / 备注 / 默认远端目录 / 凭据引用名 | `servers.json` |
| 登录密码、私钥口令 | dsh 凭据库（`credentials` 服务）；没有该服务时降级到 `secrets.json` |
| 私钥文件本身 | 你自己的磁盘上（`privateKeyPath`），插件只读它，不复制也不上传 |
| 会话记录 | 工具调用参数——**用工具传 `password` / `passphrase` 时会留下** |

**凭据引用名**：创建服务器时生成一次并写进 `servers.json`，形如 `DSH_SSH_<名字>_PASSWORD`（名字转大写、非字母数字变 `_`）；私钥口令是 `DSH_SSH_<名字>_PASSPHRASE`。引用名是持久化的，所以改服务器名不会静默弄丢已存的密码。

**两种密码后端：**

1. **dsh 凭据服务**（首选）：和 Models 页的 API 密钥同一个存储，插件重装后密码仍在；插件只写不读回工具结果。
2. **加密文件**（降级）：`secrets.json`，AES-256-GCM，密钥由 `dsh-ssh/<主机名>/<用户名>/<dsh home 绝对路径>` 派生。**这不是强安全边界**：能读到这个文件的人在同一台机器上也能重新派生出密钥。它的意义是让没有凭据服务的 profile 也能用密码认证，同时避免明文落盘、避免备份被直接 `cat` 出密码。需要更强的隔离时请用密钥认证。

**什么进仓库、什么不进：**

- 本仓库里只有代码、文档与图标，**不含任何服务器地址、用户名或密码**；
- `servers.json` 与 `secrets.json` 都在 `<DSH_HOME>` 下，不属于本仓库，也不应被提交到任何公开仓库；
- 备份时 `servers.json` 可以放心备份（描述性数据，不含秘密），但换机器/重装后要重新填一次密码——凭据引用是机器本地凭据库里的东西；
- `secrets.json` 要当作密钥对待：**不要**提交、不要共享给别的机器（密钥与机器身份绑定，换机器也解不开）。

## 设置页

入口：**设置 → 插件 → SSH 服务器**。页面由本包的浏览器半（`client.js`）绘制，通过自定义 RPC 通道 `/dsh-ssh` 与 Host 半通信；Host 半不可用时页面不会出现。

页面上可以做：

- 查看已保存的服务器列表（地址、用户、认证方式、密码是否已配置）；
- 添加 / 编辑 / 删除服务器；**编辑时可以改名称**（改名只换 agent 使用的名字，已保存的密码继续可用，等价于 `ssh_host action="update" renameTo="…"`）；
- 每行的 **★ / ☆** 图标：标星 / 取消标星（等价于 `ssh_host action="star"`）。标星的服务器不参与定期健康检查、不会被自动删除；
- 标题行右侧的图标：**图钉** = 置顶 / 取消置顶，**↑ / ↓** = 调整顺序（只在本组内移动；置顶与顺序都持久化，见下）。图标是紧凑的无边框按钮，主操作仍留在行内的「测试连接 / 设置密码 / 编辑服务器 / 删除」；
- 「默认行为」里的「健康检查间隔（小时）」与「连不上多少天后自动删除」：对应 `staleCheckHours` / `staleDeleteDays`，保存后下一轮开始生效；
- 输入或替换登录密码、私钥口令（**只写不读**：页面只显示「已配置 / 未配置」，不会回显密码）；
- 「测试连接」按钮：等价于 `ssh_host action="test"`，返回主机名 / 内核 / 运行时长 / 延迟；
- 「默认行为」区的「优先本地下载后上传」开关：对应 `preferLocalRelay`；**开启**（默认）= 先在运行 dsh 的这台机器下载，再经 SFTP 上传到服务器（适合服务器外网慢或受限）；**关闭** = 让服务器自己用 `curl`/`wget` 取（适合服务器带宽好、文件大）。
- 查看状态：构建版本、dsh home、`servers.json` 路径、当前密码后端（`credentials-service` / `encrypted-file`）、服务器数量。

密码从设置页输入不会进会话记录，这是推荐方式；从工具参数传密码则会让它留在会话日志里。

### 排序与置顶

- **置顶**：服务器分「置顶组 / 普通组」，置顶的始终排在普通组前面；组内按保存的顺序排列。`置顶` 会把该服务器放到置顶组最前，`取消置顶` 会把它追加到普通组末尾（不记忆旧位置）。置顶状态持久化在 `servers.json` 的 `pinned`，重启/换会话都保持。
- **↑ / ↓**：在**同一组内**移动一位；跨组要用置顶开关，所以组边界上的按钮是禁用的（不会「悄悄改星标/置顶」）。
- **顺序持久化**：`servers.json` 每个档案的 `order` 是组内位置；移动时会整组归一化成 0..n-1，所以多次移动/手改过文件也不会乱。旧档案没有 `order` 时按名字排序，第一次移动后自动补齐。
- `ssh_host list` 也按这个顺序输出（置顶在前，带 `顶` 列）；模型选服务器仍按名字，不受顺序影响。

## 安全说明

- **密码进会话记录的场景**：`ssh_host action="add"` / `"update"` / `"password"` 的 `password` 参数，以及 `add` / `update` 的 `passphrase` 参数。工具调用参数会被写进会话记录，可能被模型与日志看到——敏感密码请用设置页输入。
- **密码不进服务器档案、不进工具返回、不进日志**：`servers.json` 只有凭据引用，工具返回里只有「密码是否已配置」这个布尔值。
- **推荐用私钥认证**：`auth="key"` + `privateKeyPath` 指向本地私钥；私钥文件只被本地读取，不会上传到服务器。有口令的私钥可以把口令存进凭据库（设置页或 `passphrase` 参数）。
- **host key 校验：默认 `accept-new`（TOFU）**：插件现在会校验服务器主机键，与 OpenSSH 的
  三档语义对齐（配置项 `hostKeyPolicy`）：
  - `accept-new`（默认）：未知主机首次连接时把主机键写进 `known_hosts` 后放行；**已知主机但键不同
    则拒绝**，并在错误里给出「服务器出示的指纹 / 记录里的指纹」与修复指引；
  - `strict`：未知主机也拒绝（写死的服务器清单场景）；
  - `off`：不校验（旧行为，回退用）。

  `known_hosts` 与 OpenSSH **共用** `~/.ssh/known_hosts`（可用 `knownHostsFile` 改路径），所以
  `ssh_setup` 写进去的条目对插件自己同样生效，插件在 `accept-new` 下新学的键也能被本机
  `ssh` / `git` / `rsync` 直接用。支持 OpenSSH 的哈希主机名写法（`HashKnownHosts yes`）。
- **指纹可与 `ssh-keygen -lf` 对照**：拒绝信息里的 `SHA256:…` 与 `ssh-keygen -lf` 的输出逐字一致。
- **降级文件后端不是强安全边界**（见上一节）：需要强隔离时用凭据服务 + 密钥认证。
- **权限建议**：给训练机用独立账号或独立密码，按需开机；用完可以 `ssh_host action="remove"` 删掉档案（密码引用如需清理，可在凭据库里手动删除）。
- **远程桌面组件操作的是真实用户的桌面**：它不受 `dsh-desktop-control` 本地白/黑名单与急停文件约束（那些检查在运行 dsh 的机器上）。远端会留下代理脚本与一个交互式计划任务（不自动运行），详见「远程 Windows 桌面」。

## Windows 远端

Windows 上的 OpenSSH 默认 shell 是 `cmd.exe`，不能直接执行 POSIX 命令。插件按远端平台自动切换命令包装、路径与后台任务机制，不需要手工配置：

- **探测**：先 `uname -s`，成功即 POSIX；失败则用 PowerShell 问 Windows 版本，成功即 Windows（MINGW / MSYS / CYGWIN 的默认 shell 也算 Windows）。结果缓存在连接上，每条连接只探测一次。
- **命令**：Windows 上每条命令都包进
  `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64>`：
  输出是 UTF-8（`[Console]::OutputEncoding`），stdout / stderr 分开，退出码由包装器里的
  nonce 标记带回（命令自己 `exit N` 时用 SSH 通道的关闭码兜底）。`Write-Host` 走上 stdout，
  `Write-Warning` / `Write-Verbose` 走上 stderr，二者都不会再产生 CLIXML 噪音。
- **路径**：逻辑路径统一用 Windows 写法（`C:\Users\me`），SFTP 边界转成 `/C:/Users/me`；
  `defaultRemoteDir`、`~`、相对路径、`C:\` / `C:/` / `/C:/` 三种绝对写法都支持。
- **任务**：`ssh_job` 用 S4U 计划任务启动（见「`ssh_job`」一节），日志用 SFTP 按字节范围读取，
  跨多字节字符时按 UTF-8 字符边界截断，`nextOffset` 按实际消费字节推进（CJK 日志不丢字节、不漂移）。
- **取文件**：`ssh_fetch` 的 `remote-direct` 用 `curl.exe`，没有则 `wget.exe`，再没有用
  PowerShell `Invoke-WebRequest`。

要求与边界：

- 远端需要 **Windows PowerShell 5.1+**（Win10 / 11 自带，Server Core 也带）；
- 单条命令约 **1900 字符上限**（OpenSSH 默认 cmd shell 的命令行上限 8191 + base64 包装开销）；
- Windows 上不支持 UNC 路径（`\\server\share`），请用盘符路径；
- S4U 任务只能访问**本地资源**（Task Scheduler 对 S4U 的固有限制）：需要访问网络共享的长任务请改在
  命令里显式建立凭据，或改用 POSIX 远端；
- 计划任务注册失败（例如账号策略禁止）会让 `ssh_job start` 返回可读错误；被 `stop` 的任务退出码记为 `143`；
- 默认 shell 是 WSL 的 `bash` 时会被当成 POSIX 远端（`uname` 报 Linux），此时 shell 与 SFTP
  看到的可能不是同一个文件系统——请改用 Windows 默认 shell，或全部使用 PowerShell 可达的盘符路径。

## 远程 Windows 桌面

在 `dsh-desktop-control` 已启用时，本插件多出两个工具，用来**通过 SSH 操作另一台 Windows 电脑的真实桌面**：截图看屏幕、鼠标点击拖拽、键盘输入、聚焦窗口、走 UI Automation。

### 前提

1. `dsh-desktop-control` 已安装并**启用**。本组件复用它的 `scripts/desktop-agent.ps1`（DPI 感知、点击阶梯、截图降级、UIA 都在里面），不自带第二套桌面实现；包目录在插件加载时从运行中的 profile 自动定位（必要时可用 `remoteDesktopControlDir` 指定）。
2. 远端是 **Windows**，且 `ssh_host action="test"` 能连上（平台识别为 Windows）。
3. 远端该 SSH 账号**当前有交互式登录桌面**（锁屏可以，注销/无会话不行）。计划任务按当前账号的交互式会话启动；检测不到会话时会返回可读错误，而不是一直等。
4. 远端有 `wscript.exe`（Windows 自带）用于隐藏启动；没有时退化为可见的 `cmd` 启动（每次调用会在远端桌面闪一个控制台窗口）。

组件被关闭（`remoteDesktop: false`）、`dsh-desktop-control` 未安装或被禁用时，这两个工具不出现；调用也会明确报 `PREREQUISITE_DISABLED`。

### 为什么用「交互式计划任务」

Windows OpenSSH 的会话落在 **Session 0**，那里没有交互式桌面：`SendInput`、`CopyFromScreen`、UI Automation 全都作用不到用户看到的窗口。所以组件在远端注册一个**交互式计划任务**（Interactive logon + Highest），由它把代理跑进用户会话；每次工具调用是一次「SSH → 起任务 → 代理执行一个动作 → 回传结果」的往返。代理的 stdin/stdout 由 `.cmd` 做操作系统级重定向（`.NET` 字符串管道会按控制台代码页解码 UTF-8，中文窗口标题会变乱码），并由 `wscript` + `agent.vbs` 以隐藏窗口启动——否则每次调用都会在远端桌面弹出一个抢焦点的控制台窗口。

### 工具

| 工具 | action | 说明 |
|---|---|---|
| `ssh_desktop_screen` | `info` | 屏幕/虚拟桌面/显示器（各自 DPI）/光标/前台窗口 |
| | `windows` | 窗口列表（前台优先，其余按面积排序），拿 `hwnd` 或标题给后续动作 |
| | `screenshot` | 远端截图并取回本机，返回 `path` 给 `read_image`；`maxWidth: 0` = 不缩放 |
| | `ui_dump` | 窗口的 UI Automation 树（`hwnd` 或 `window` 标题；`uiFilter` / `maxNodes` 收窄） |
| `ssh_desktop_action` | `focus` | 把窗口切到前台；`state` 可 `restore` / `maximize` / `minimize` |
| | `move` / `click` / `drag` / `scroll` / `down` / `up` | 鼠标；坐标是远端屏幕的**物理像素** |
| | `key` / `text` | 按键（`key` 或 `combo`，如 `Ctrl+C`）与输入文本（`\n` 换行、`\t` Tab） |
| | `sequence` | 一次完成「聚焦窗口 + 多步动作」：`steps` 支持 `click` / `key` / `text` / `wait` |
| | `ui_invoke` / `ui_set_value` | 按 UIA 的 `name` / `automationId` / `controlType` 触发控件或写输入框；不动鼠标、不抢焦点 |

典型流程：

```text
ssh_host { action: "test", name: "win-pc" }                       # 先确认是 Windows 且连得上
ssh_desktop_screen { action: "info", host: "win-pc" }              # 坐标、DPI、前台窗口
ssh_desktop_screen { action: "windows", host: "win-pc", filter: "记事本" }
ssh_desktop_screen { action: "screenshot", host: "win-pc", maxWidth: 0 }
#   用 read_image 打开返回的 path，确认界面与目标位置
ssh_desktop_action {
  action: "sequence", host: "win-pc", window: "记事本",
  steps: [
    { action: "click", x: 400, y: 300 },
    { action: "text", text: "hello 中文" },
    { action: "key", combo: "Ctrl+S" },
    { action: "wait", ms: 500 }
  ]
}
ssh_desktop_screen { action: "screenshot", host: "win-pc" }        # 复核
```

### 坐标与截图

- 所有坐标都是**物理像素**（代理进程 DPI-aware），不是系统设置里显示的「逻辑分辨率」；`info` 会给出主屏 DPI 与每块显示器的矩形/DPI。混合缩放时坐标仍统一用物理像素。
- `screenshot` 返回 `frame`（实际覆盖的物理像素矩形）与 `scale`（物理像素 / 图像像素）。`maxWidth: 0` 时 `scale = 1`，**图内像素就是物理像素**：点击坐标 = `frame.x + 图上 x`、`frame.y + 图上 y`（截整屏时 frame 原点就是虚拟桌面原点）。默认会缩放到 1600 宽，按 `scale` 换算。
- 图是空白（`blank: true`）= 远端锁屏/息屏或窗口最小化，不等于截图坏了；先让远端解锁，或对目标窗口 `state: "restore"`。
- 截图尽量别用 `allowActivate`（会还原并切前台，打扰远端用户）。

### 延迟与 `sequence`

每次调用都是一次计划任务往返，约 **2–5 秒**（UIA 首次 attach 的 `ui_dump` 会更久）。所以**多步操作优先放进一个 `sequence`**：把 focus + click + text + key + wait 合成一次往返，而不是连续调四次工具。每一步的结论都在返回的 `steps` 里（失败会中止，可加 `continueOnError: true` 继续）。

### 选择顺序（最不打扰优先）

1. **UIA**：`ui_dump` 找到控件 → `ui_invoke` / `ui_set_value`；不动光标、不抢前台。
2. **点击阶梯**：`click` 自动按 UIA → 后台消息 → 闪点 → 真实点击降级，返回里的 `planned` / `attempts` 说明用了哪一档。
3. **真实输入**：以上都不可用时才落到真实 SendInput，这会动远端用户的鼠标/键盘。

### 安全与边界

- 这是**真实用户正在使用的桌面**：不要关闭带未保存内容的窗口，不要向不认识的窗口输入密码/令牌等敏感信息；动作前先 `windows` 看前台是谁，`click` 返回的 `coveredByTitle` 与目标窗口不一致说明点被挡住了。
- 本组件**不套用** `dsh-desktop-control` 的本地白/黑名单与急停文件——那些检查在运行 dsh 的这台机器上，管不到远端。远端操作的目标由调用方自己确认。
- `hwnd` 只在那个窗口还存在时有效：窗口被应用重建后要重新 `windows` 取。对可能被重建的窗口优先用 `window` 标题（`focus` / `sequence` / `ui_dump` 都支持），标题由代理在同一次运行里解析。
- 需要 Windows PowerShell 5.1+，且远端允许注册交互式计划任务；注册被策略拒绝时会返回 Task Scheduler 的错误文本。
- 远端会留下 `%USERPROFILE%\.dsh-ssh\remote-desktop\`（代理脚本 + 两个启动器 + 一次请求/响应文件）和一个计划任务 `dsh-ssh-remote-desktop-*`。任务不会自动运行，只在工具调用时启动；不再需要时手动删目录与任务即可。

## 已知限制

- **远端支持 POSIX（Linux / macOS）与 Windows**：POSIX 命令按 bash/sh 写，Windows 命令按 PowerShell 写（自动识别）。Windows 的边界见「Windows 远端」一节。`ssh_job` 在 POSIX 上依赖远端有 `bash`（`setsid` 可选，没有时退化为 `nohup`）。
- **Windows 单条命令约 1900 字符上限**：更长的脚本先上传成 `.ps1`，再用 `powershell -File` 执行。
- **Windows 后台任务依赖计划任务（S4U）**：注册被策略拒绝时 `ssh_job start` 会失败并给出 Task Scheduler 状态；被 `stop` 的任务退出码记为 `143`；S4U 任务只能访问本地资源。
- **`ssh_exec` 超时不会杀远端进程**：超时只关闭 SSH 通道并返回 `timedOut: true`，远端命令可能继续运行。要真正停止长任务，用 `ssh_job start` + `ssh_job stop`。
- **大目录逐文件传输慢**：SFTP 逐个文件传，几万个小文件会明显偏慢。建议先打包成归档再传，在远端用 `ssh_exec` 解包。
- **分片上传会占约 2 倍远端空间**：分片与目标文件在拼接期间同时存在，拼接并校验成功后才删片；失败时保留分片用于续传，需要手动清理 `<目标>.dsh-ssh-part-*`。分片上传要求远端能执行 shell 命令（POSIX `cat` / Windows PowerShell），受限 shell 环境请用 `chunkSizeMB: 0` 走单流传输。
- **`ssh_fetch` 的 `remote-direct` 依赖服务器上有 `curl` 或 `wget`**：两者都没有时会报错并提示改用 `local-relay`（默认模式）。
- **`ssh_fetch` 的 `local-relay` 需要本机能访问该 URL**：下载走运行 dsh 的这台机器，且下载期间占用本机临时磁盘（约文件大小）；服务器外网受限而本机也没有出口时，只能考虑先在其他地方取到文件再用 `ssh_upload`。
- **符号链接**：上传目录时跳过链接；下载目录时按普通文件处理，不保证链接语义。
- **远端 home 依赖登录 shell 探测**：`~` 与相对路径按登录 shell 报告的 `$HOME` 展开（每条连接探测一次并缓存，不再假定 `/root`）。如果远端限制登录 shell（例如 `ForceCommand`）导致探测不到 home，涉及 `~` / 相对路径的调用会报错，请改用绝对路径。
- **不支持交互式 TTY**：需要现场输入的程序（`vim`、交互式 `apt` 确认）会挂到超时。请用非交互参数。
- **删除服务器不清理密码**：`ssh_host action="remove"` 只删档案，凭据库里的密码引用仍然在（这样误删档案后重新 add 同名服务器还能用回密码）。
- **后台任务的状态依赖远端文件**：机器重启后任务目录（`<登录 home>/.dsh-ssh/jobs/`）里的 PID 可能指向已消失的进程，`status` 会报 `unknown`，但日志仍可读。`stop` 只发 SIGTERM，不跟进 SIGKILL。
- **`update` 不能改名**：`name` 是主键；要改名请 `remove` 后 `add`。
- **远程桌面只支持 Windows 远端**：POSIX 远端没有这套桌面代理；桌面操作请直接用 `ssh_exec` / `ssh_job`。
- **远程桌面依赖交互式登录会话**：SSH 登录落在 Session 0，组件靠**交互式计划任务**把代理跑进用户会话；远端账号注销/无桌面会话、或 SSH 账号与登录桌面账号不一致时会超时并给出诊断，不会静默失败。
- **远程桌面每次调用是一个计划任务往返**：约 2–5 秒（`ui_dump` 更久），多步操作请合并成 `sequence`；远端会留下 `~/.dsh-ssh/remote-desktop/` 与一个计划任务，不自动运行，不需要时手动删除。
- **远程桌面的 hwnd 会失效**：窗口被应用重建后旧 `hwnd` 不再有效（返回 `WINDOW_NOT_FOUND`），重新 `windows` 取，或改用 `window` 标题。

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| 设置页没有「SSH 服务器」卡片 | 插件没激活：确认 profile 的 `dsh.profile.bundles` 里有 `dsh-ssh`，并在插件目录跑过 `npm install`，然后重载 / 重启 dsh |
| `Cannot find module '@deepseek-ai/schemastery'` | 插件目录没跑 `npm install`（缺这个依赖时整行不激活） |
| `the ssh2 dependency is not installed` | 插件目录没跑 `npm install` |
| `authentication failed` | 用户名 / 密码 / 私钥不对；先在设置页点「测试连接」 |
| `connection refused` | 端口写错，或远端 sshd 没在监听 |
| `connection timed out` | 地址 / 端口 / 防火墙 / 安全组 |
| `host could not be resolved` | 主机名或 DNS 问题 |
| `no password stored for ...` | 还没存密码：用设置页，或 `ssh_host action="password"` |
| `status` 显示 `unknown` | 机器重启过，或任务目录被清理；日志通常仍可读 |
| `could not determine the remote platform` | 远端 `uname` 不可用且 PowerShell 也调不动；Windows 需 Windows PowerShell 5.1+ |
| `this command is too long for a Windows remote` | Windows 单条命令约 1900 字符上限：把脚本上传成 `.ps1`，再用 `powershell -File` 执行 |
| Windows 上 `ssh_job start` 失败 | 错误里带 Task Scheduler 的 state / LastTaskResult：通常是没有注册计划任务的权限，或账号策略禁止 S4U |
| 传输很慢 | 大目录先打包再传，见「已知限制」 |
| `tool returned invalid output` | 插件自身的返回 schema 问题；请带上命令与原始输出开 issue |
| 远程桌面工具不出现 | 先确认 `dsh-desktop-control` 已**启用**（设置 → 插件），再加载 `ssh-remote-desktop` skill；组件只在两者都满足时可用 |
| `PREREQUISITE_DISABLED` | `dsh-desktop-control` 被禁用或未注册：启用它后再调用 |
| `NOT_WINDOWS` | 目标是 Linux/macOS 远端；远程桌面只操作 Windows |
| `REMOTE_DESKTOP_NO_INTERACTIVE_SESSION` | 远端没有该账号的交互式桌面会话：先在远端用同一账号登录桌面，再重试；诊断里带 explorer 会话号与任务状态 |
| `TASK_REGISTER_FAILED` / `TASK_START_FAILED` | 远端不允许注册/启动交互式计划任务（权限或账号策略） |
| `REMOTE_DESKTOP_EMPTY_RESPONSE` | 远端代理没产出响应：下一次调用会自动重新上传代理再试一次；仍失败看诊断里的 agent stderr |
| `SCREENSHOT_INVALID` / `SCREENSHOT_TRANSFER_FAILED` | 截图 PNG 无效或 SFTP 取回失败；远端文件路径在错误里，可手动排查磁盘/权限 |
| `UI_UNAVAILABLE` | 该窗口没有暴露 UI Automation 树；改用 `ssh_desktop_screen action="screenshot"` + 坐标点击 |

## 实现结构

```text
dsh-ssh/
├── index.js            # Host 半：Config、按需工具层、工具注册、设置页策略、RPC 接线
├── client.js           # Client 半：设置页（浏览器端）
├── lib/
│   ├── on-demand.mjs   # 按 Agent 可见的工具层（ctx.tools.include(view) + 事件重算）
│   ├── tools.mjs       # 六个工具定义（严格 JSON Schema，含返回值校验）
│   ├── skill.mjs       # `ssh-remote` 运行时 skill（说明书 + 放行的触发点）
│   ├── skill-content.md # skill 正文（模型加载后才看到的 markdown）
│   ├── service.mjs     # 档案 + 凭据 + 连接池的统一服务层
│   ├── profiles.mjs    # servers.json 的读取、校验与原子写入
│   ├── secrets.mjs     # 凭据库 / 加密文件两种密码后端
│   ├── ssh.mjs         # ssh2 封装：连接池（keepalive + 空闲回收）、exec、SFTP、JobManager（平台感知）
│   ├── windows.mjs     # Windows 远端：平台探测辅助、PowerShell 包装、路径转换、计划任务 job 脚本
│   ├── desktop-control.mjs      # 定位已安装的 dsh-desktop-control（复用其代理脚本）
│   ├── remote-desktop.mjs       # 远程桌面传输：交互式计划任务、请求/响应文件、截图取回
│   ├── tools-remote-desktop.mjs # 远程桌面两个工具（ssh_desktop_screen / ssh_desktop_action）
│   ├── skill-remote-desktop.mjs # `ssh-remote-desktop` 运行时 skill
│   ├── skill-remote-desktop-content.md # 远程桌面说明书
│   └── rpc.mjs         # 设置页的 RPC 通道（/dsh-ssh）
├── cordis.patch.yml    # 顶层 insert：全局挂载 + 配置项
├── locale/{zh,en}.json # 插件卡片标题与描述
├── icon.svg
├── README.md
└── CHANGELOG.md
```

## 开发与测试

```bash
npm install          # 装 ssh2 与 schemastery
npm test             # node --test "test/**/*.test.mjs"
```

- `test/live-windows.mjs` 是环境变量驱动的 Windows 真机 E2E（缺环境变量时跳过），用法见文件头注释。
- `test/live-remote-desktop.mjs` 是远程桌面组件的 Windows 真机 E2E（同样 env 驱动、缺变量跳过）：驱动真实工具层，覆盖 info / windows / 截图取回 / move / sequence / ui_dump / 隐藏启动器 / 前提拦截，并校验每个返回值对自己声明的 schema。默认动作刻意非破坏性（不点击、不输入、不改窗口状态）；加 `DSH_SSH_LIVE_OPERATE=1` 才额外跑真实操作闭环：启动独立记事本 + 临时文件 → 点击、输入中文、Ctrl+S → SFTP 读回文件逐字核对。

## 图标

包根 `icon.svg` 按 dsh 官方插件的矢量语言手绘：36×36 透明底、官方 artwork 调色板、一个意象。

同一份图标在**三处界面**生效：

| 位置 | 来源 |
|---|---|
| 插件页卡片 / 详情页头图 / 「包含的组件」行 | `package.json` 的 `"icon": "./icon.svg"`（Host 读包清单，声明即可） |
| 「设置 → 插件 → 内置插件配置」卡片插画 | client 半把同一份字节以 data URI 登记进 `globalThis.__DSH_PLUGIN_ITEM_ARTWORK__['dsh-ssh']`；**需要** dsh-plugin-devkit 的 `scripts/patch-plugin-item-artwork.mjs --apply` 给随附的插件管理页补一次查询逻辑，否则回落官方默认插画 |

改图标的正确顺序：改 `icon.svg` → `node <devkit>/scripts/embed-plugin-artwork.mjs .`（同步 `client.js` 里的
`ITEM_ARTWORK_URI`）→ 跑本包测试。图标规范全文见 dsh-plugin-devkit 的 skill
`dsh-plugin-development/references/icon-design-language.md`。

## 仓库与许可证

- 仓库：<https://github.com/lldwb/dsh-ssh>（公开）
- 许可证：[MIT](./LICENSE)
- `package.json` 里的 `"private": true` 只阻止误发 npm，不影响本地安装，也与仓库可见性无关。
- 变更历史见 [CHANGELOG.md](./CHANGELOG.md)。
