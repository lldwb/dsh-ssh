# SSH 远程操作

用 `ssh_*` 工具在一台**已保存的** SSH 服务器上执行命令、传文件、跑后台长任务。

> **工具是按需的，加载本技能后从下一步出现。** 八个 `ssh_*` 工具平时不在模型工具表里
> （每请求省下约两万字符的 schema）。你加载本技能后，它们从**下一个模型步**开始可见：
> - 如果这一步还调不到 `ssh_host` / `ssh_exec`，不要当成"没有这个能力"，下一步再调；
> - resume / fork 之后的会话若工具又不见了，重新加载一次本技能即可；
> - `minimal` 这类没有 `skill` 工具的模式不门控，工具始终可见。

## 0. 先建档，再操作

`host` 参数在所有工具里都是**已保存服务器的名字**，不是 IP 地址。还没建档就先 `ssh_host`：

```text
ssh_host { action: "list" }                                   # 默认 action，看已有哪些服务器
ssh_host { action: "add", name: "gpu", host: "1.2.3.4", port: 22, user: "root", defaultRemoteDir: "/root/autodl-tmp" }
ssh_host { action: "test", name: "gpu" }                      # 连一下，返回主机名/内核/运行时长/延迟
```

**密码走凭据库，不要在会话里贴密码。** 优先让用户在「设置 → 插件 → SSH 服务器」里输入；
确实要在会话里存，才用 `action: "password"`，并知道它**会留在会话记录里**。密钥认证给
`privateKeyPath`（口令用 `passphrase`）。`ssh_host` 的返回里永远没有密码，`servers.json` 里
也只有一条凭据引用。

不传 `host` 时的解析顺序：配置的 `defaultHost`（存在该名字才算）→ 只有一台服务器时用它 →
否则报错，要求显式传。**不要靠这个隐式规则猜机器**，多台服务器时一律显式给 `host`。

## 1. 选哪个工具（一条判据）

| 要做的事 | 工具 |
|---|---|
| 一条命令、要 stdout/stderr | `ssh_exec` |
| 本地 → 服务器 传文件/目录 | `ssh_upload` |
| 服务器 → 本地 取文件/目录 | `ssh_download` |
| 把 URL 上的文件弄到服务器 | `ssh_fetch` |
| 会跑很久的任务（训练/编译/大下载） | `ssh_job` |
| 需要装 Python 依赖（缺 wheel 就慢到装不上） | `ssh_deps` |
| 要让 **git / rsync / git-annex / scp** 也能连这台机 | `ssh_setup` |

**判据只有一条：这条命令会不会跑超过几十秒？** 会 → `ssh_job`；不会 → `ssh_exec`。
`ssh_exec` 会**等命令结束**并把输出带回来（`timeoutSec` 默认 120），拿它跑训练只会被超时掐断，
还拿不到中间日志。

## 1.5 Windows 远端（自动识别，命令按 PowerShell 写）

平台由插件自动探测（`uname -s` 成功 = POSIX；否则用 PowerShell 探测 = Windows），不需要配置。
**Windows 远端的 `ssh_exec` / `ssh_job` 命令要按 PowerShell 写，不是 bash/cmd**；输出统一为
UTF-8（中文不再乱码），退出码取自原生命令（`cmd /c exit 7` 会得到 7；纯 PowerShell cmdlet 的
非终止错误不改变退出码，这是 PowerShell 语义）。

- 路径：`C:\Users\me\a.txt`、`/C:/Users/me/a.txt`、`~`、相对路径（相对 `defaultRemoteDir`，
  未配置则相对登录 home）都可用；UNC（`\\server\share`）不支持。
- `ssh_host action="test"` 在 Windows 上返回 `platform: "Windows 10.0.xxxxx"` 与运行时长。
- **单条命令有长度上限（约 1900 字符）**：长脚本先 `ssh_upload` 传 `.ps1`，再
  `ssh_exec command="powershell -File C:\path\script.ps1"`。
- `ssh_job` 在 Windows 上通过 **S4U 计划任务**启动（不需保存密码、不要求交互式登录，SSH 断开
  后继续跑），任务结束自行删除注册；`stop` 结束进程树并删任务，只有真杀掉进程时才记 `exitCode`
  为 `143`。注册成功但启动失败会直接报错并带 Task Scheduler 状态，不返回幻影 job。
- `ssh_fetch mode="remote-direct"` 在 Windows 上依次尝试 `curl.exe`、`wget.exe`、
  PowerShell `Invoke-WebRequest`。
- 需要 Windows PowerShell 5.1+（Win10/11 自带）。

## 2. `ssh_exec`：单条命令

```text
ssh_exec { host: "gpu", command: "nvidia-smi" }
ssh_exec { host: "gpu", command: "cd /root/app && python train.py --dry-run", timeoutSec: 60 }
```

- **每次调用都是独立 shell**：上一条的 `cwd`、环境变量、`cd` 都不会保留。多步用 `&&` 串起来，
  或用 `cwd` 参数指定起始目录（`~` 与相对路径按登录 home 解析）。
- 输出按 `maxOutputBytes`（默认 65536）**按流**截断，返回里 `stdoutTruncated` / `stderrTruncated`
  会标出来：看到截断就用 `head` / `grep` / `tail` 缩小范围，**不要重复跑同一条大输出命令**。
- 退出码非 0 或超时 → `ok: false`，`stdout`/`stderr`/`exitCode`/`timedOut` 仍然返回，照常分析。
- 超时只关闭通道，**远端进程可能还在跑**；要真正可控地停，用 `ssh_job`。

## 3. `ssh_fetch`：URL → 服务器，两种模式

```text
ssh_fetch { host: "gpu", url: "https://example.com/w.pt", remotePath: "w.pt" }                        # 默认 auto
ssh_fetch { host: "gpu", url: "https://example.com/w.pt", remotePath: "w.pt", mode: "local-relay" }
ssh_fetch { host: "gpu", url: "https://example.com/w.pt", remotePath: "w.pt", mode: "remote-direct" }
```

- **`local-relay`（默认）**：在本机下载（**自动走系统代理**）到临时文件，再 SFTP 上传，结束清理临时文件。
  实测（2026-12-01，PyPI 55MB wheel）：本机直连 156 KB/s、走系统代理 903 KB/s、上传 4.75 MB/s、
  云主机直连 PyPI 只有 501 KB/s —— **本机走代理再上传（约 73 秒）明显快于服务器直连（110 秒）**。
  适合**服务器外网慢/限速/被墙**，或本机有代理而服务器没有。
- **`remote-direct`**：在服务器上 `curl`/`wget`。适合**文件大、服务器带宽好**、不想占本机
  磁盘与出口。服务器没有 `curl`/`wget` 会报错并提示改用 `local-relay`。
- `mode` 不传或 `auto` → **本地中转**（`preferLocalRelay` 默认 `true`）。
  走本地中转时，插件会实测本机下载速度：**低于 `localRelayFloorKBps`（默认 256 KB/s）且文件够大（≥512KB）**
  时自动回退「服务器直连」，并在返回摘要里写明回退原因；`localRelayFloorKBps: 0` 表示永不回退。
  显式传 `mode` 时不做任何回退。
  返回里的 `mode` 是**实际生效**的模式（`local-relay` 或 `remote-direct`）。`timeoutSec` 默认 600。

## 3.1 装依赖：直接用 `ssh_deps`（先查有没有，缺了才本机下载再上传）

`ssh_deps` 把整条链路固化成一个调用，**不要自己拼 `pip install` / `pip download` 命令**：

```text
ssh_deps { host: "gpu", packages: "torch torchvision" }                 # 缺什么装什么
ssh_deps { host: "gpu", packages: "torch", action: "check" }            # 只查有没有
ssh_deps { host: "gpu", packages: "torch", python: "/data/venv/bin/python" }  # 指定解释器
```

流程（每一步都有原始输出进 `evidence`）：① `python3 -V` + `uname -m` 探平台；
② 逐个 `import` 检查——**已经有的不动**；③ 缺的本机 `pip download`（自动读系统代理，
按远端平台/ABI 选 wheel）；④ 本机太慢（低于 `localRelayFloorKBps`）就回退服务器直连并说明；
⑤ 上传 wheelhouse → 远端 `pip install --no-index --find-links` → 再 `import` 验证。

返回的 `mode` 说明实际走了哪条路（`already-satisfied` / `local-relay` / `remote-direct`）；
`ok: false` 时不要重试同一条命令，按 `summary` 的原因处理（缺 python / pip / wheel 平台不匹配 /
磁盘满 / 无权限）。

## 3.2 手工场景：服务器装包很慢

服务器 `pip`/`npm`/`apt` 慢或失败时（国内云主机访问 PyPI 常被限速），**别反复重试直连**：
本机下载（`ssh_fetch` 对 URL→服务器最省事，本机走系统代理）→ `ssh_upload` 上传（大文件先打包）
→ `ssh_exec` 本地安装（wheel 与目标 ABI 要对上；不知道远端版本就先 `python -V`）。

判据：单包下载 < 300 KB/s，或出现 `Read timed out` / `Connection reset`，就切这套，别继续等。

## 3.3 让外部程序也能用：`ssh_setup`

`ssh_*` 工具用插件自己的客户端 + 凭据库，**不需要**本机 OpenSSH；但 `git`、`rsync`、
`git-annex`、`scp` 只认本机 OpenSSH 的密钥与配置。要跑 `git push ssh://…` 或
`git annex copy --to <rsync remote>` 前先：

```text
ssh_setup { action: "status" }                 # 先看缺什么
ssh_setup { action: "apply" }                  # 一次补齐（幂等）
ssh_setup { action: "apply", alias: "nas" }    # 指定 ssh 别名（默认=服务器名）
ssh_setup { action: "revoke" }                 # 回收
```

`apply` = 生成本地密钥 → 追加到远端 `authorized_keys` → 写 `known_hosts` → 写
`~/.ssh/config` 别名 → 档案切密钥认证 → 用新密钥重连验证（`verified: true` 才算成功）。
之后外部程序直接用别名：`ssh nas`、`git clone ssh://nas/<路径>`。

- **别手工拼这四步**：`known_hosts` 缺条目报 `Host key verification failed`；写 config 带上
  BOM 会让 ssh 报 `Bad configuration option`。本工具全程 UTF-8 无 BOM。
- 外部工具报 `Permission denied (publickey,password)` 时，先跑 `status` 看是否准备好。
- `ssh_setup` 只管本机准备，**不装远端软件**（缺 `rsync`/`git-annex` 另行安装）。

## 4. `ssh_job`：后台长任务

```text
ssh_job { action: "start", host: "gpu", command: "python train.py", label: "train", cwd: "/root/app" }
  → jobId / dir / pid / logFile / startedAt
ssh_job { action: "status", host: "gpu", jobId: "train-20261124120000-ab12cd" }
ssh_job { action: "log",    host: "gpu", jobId: "...", offset: 0, maxBytes: 65536 }
ssh_job { action: "stop",   host: "gpu", jobId: "..." }
ssh_job { action: "list",   host: "gpu" }
```

- `start` 在 POSIX 用 `setsid nohup`、在 Windows 用计划任务，**调用立即返回**；工具调用之间
  不需要保持连接，断线不影响任务。
- 轮询用 `status` + `log`。`log` 返回 `nextOffset`，下次把它传回 `offset` 就只读**新增部分**，
  不会重复下载整份日志；`truncated: true` 表示这次没读完，继续用 `nextOffset` 读下一段。
- 状态只靠远端任务文件（`job.pid` / `job.exit` / `job.log`）判定：`running` / `exited` /
  `unknown`。`exitCode` / `pid` / `logBytes` 在"不适用或未知"时是 `-1`，不是 `null`。
- `stop` 给进程组发 SIGTERM，用于"还在跑但不想等了"；任务已 `exited` 后再 stop 会返回
  "没有可终止的进程"——那不是错误。
- 别指望 `ssh_job` 的日志是实时的：它读远端文件，程序自己把输出刷到 stdout 才可见
  （Python 记得 `-u` 或 `flush=True`，否则缓冲区没满时日志是空的）。

## 5. 传文件：`ssh_upload` / `ssh_download`

```text
ssh_upload   { host: "gpu", localPath: "E:/data/train", remotePath: "/root/autodl-tmp/train" }
ssh_download { host: "gpu", remotePath: "/root/autodl-tmp/out", localPath: "E:/out" }
```

- 目录递归传输，结构原样重建；`remotePath` 就是目标目录**本身**；缺失目录自动创建。
- `remotePath` 相对路径以 `defaultRemoteDir` 为基准；`ssh_exec` 的 `cwd` 按登录 home 解析。
- 大量小文件先打包再传（`tar czf`），SFTP 逐文件很慢；符号链接会跳过。

## 6. 出错先看什么

| 现象 | 先做什么 |
|---|---|
| `no password stored for ...` | 让用户在设置页存密码，或用 `ssh_host action="password"` |
| 连接超时 / refused / 认证失败 | `ssh_host { action: "test", name }`；核对 `host`/`port`/`user`/`auth` |
| `could not determine the remote platform` | 远端既没有可用的 `uname`，PowerShell 也调不动；确认 Windows 上有 PowerShell 5.1+ |
| `too long for a Windows remote` | Windows 单条命令约 1900 字符上限：把脚本上传成 `.ps1`，再用 `powershell -File` 执行 |
| `host is required` | 没有 `defaultHost` 且不止一台：显式传 `host` |
| 输出被截断 | 缩窄命令（`head`/`grep`），或调大 `maxOutputBytes`；**不要反复重跑** |
| `主机键与 known_hosts 记录不符` | 机器换键或中间人：核对两个 `SHA256:` 指纹，确认后 `ssh_setup revoke` + `apply` |
| `tool returned invalid output` | 插件返回 schema 问题：带上命令与原始输出开 issue |

## 7. 什么时候**不该**加载本技能

只读本地文件、跑本机命令、改本机代码时**不要**加载——那用普通文件与 shell 工具。
本技能只在"目标机器是另一台服务器、要走 SSH"时才需要。已经确认不是远程操作却加载了它，
等于白白多一段说明书，还让八个用不上的工具进工具表。
