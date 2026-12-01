# Runweave 与本机 Agent 数据 Restic → Google Drive 定期备份与迁移还原方案

> **场景与成功表现**：当前公司 Mac 即将退还，通过 `Restic + Rclone` 将本机 Runweave 与原生 Agent 的全部高价值数据、配置及运行中 SQLite 持续增量备份到个人 Google Drive；在新电脑上仅需输入仓库密码解包后，即可让新电脑的 Agent 读取随包自带的 `RESTORE.md` 与 `MANIFEST.json` 完成路径重映射与可运行还原。

---

## 1. 目标与非目标

### 目标

1. **基于本机真实数据全量覆盖高价值资产**：完整覆盖 `~/.runweave`（含 `settings.yaml` 指向的核心业务目录 `browser-profile/<profile-id>/`、项目经验、进化库、活动库、日报、浏览记录、研究资料、定时任务、快捷指令等）以及本机 5 个原生 Agent 目录（`~/.codex`、`~/.claude`、`~/.gemini`、`~/.pi`、`~/.agents`）。
2. **安全处理持续写入数据**：对运行中的 SQLite（WAL 模式）、持续追加的 JSONL、高频覆写的 JSON/YAML 配置文件做一致性快照与完好性校验，**不中断本机正常工作，不向云端写入半截/损坏文件**。
3. **块级增量与多版本留存**：依托 Restic 内容分片去重（CDC）与压缩，避免 1–3GB 大 SQLite 每次微改即全量重传，同时支持按时间点回滚。
4. **低本机磁盘开销**：适配当前磁盘仅剩 **38Gi（已用 92%）** 的现实约束，不向本地 Google Drive 挂载目录做双份全量拷贝，临时区按需释放。
5. **新机 Agent 自助还原**：每次快照内置自描述 `MANIFEST.json` 与给新机 Agent 读的 `RESTORE.md`，仓库外层提供明文解包引导 `README-HOW-TO-UNPACK.md`，新机可由 Agent 端到端完成路径替换、合并与服务恢复。
6. **两阶段生命周期**：支持退机前每天自动热备（`daily`），以及交机当天停服执行一次性全量静态冷备（`cold`）。

### 非目标（明确不做）

- **不做多机实时双向同步**：本方案面向“旧机退还 → 新机接管”的单向备份迁移，不解决两台机器同时读写后的冲突合并。
- **不修改 Runweave 业务源码**：所有备份脚本与配置独立落在 `~/.runweave-backup/`，不引入产品代码改动，也不新增单元测试或仓库 YAML 测试计划。
- **不做数据脱敏**：按用户确认保留原始配置、记忆与会话内容；依靠 Restic 仓库端到端加密保护云端数据。
- **不迁移可重建/重装的二进制与缓存**：排除 `dev-sessions/`、`beta-pool/`、`server/releases/`、`research-mcp/releases/`、`session-search/`（FTS5 派生索引）、`terminal-code-reviews/*/saved/`（评审代码仓库快照）、`packages/`、`npm/`、`cache/`、`logs/`、锁文件与临时文件。
- **不在代码仓库或云盘明文中保存仓库密码与敏感 token**：仓库密码由用户独立存放于个人密码管理器/备忘录。

---

## 2. 本机现实基线与资产盘点（2026-12-01 实测）

### 2.1 硬件与环境事实

`$SOURCE_HOME` 表示源机用户主目录，`<profile-id>` 以源机配置中的实际值为准。

| 项目              | 实测现状                                                                                                                                                                                                                           | 对方案的硬约束                                                                                                                                              |
| :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 当前用户目录      | `$SOURCE_HOME`                                                                                                                                                                                                                     | `settings.yaml` 等配置含大量 `/<source-home>/...` 硬编码绝对路径，新机还原必须支持路径重映射                                                                |
| 磁盘空间          | `/System/Volumes/Data`：460Gi 总量，已用 388Gi，**仅剩 38Gi（92%）**                                                                                                                                                               | **严禁**复制整份 17GB 数据到临时区或 Google Drive 本地镜像；单次全量 SQLite 热备 staging 峰值实测约 **6.5GiB**（301 个有效库），脚本入口硬检可用空间 ≥ 12GB |
| Google Drive 现状 | 已安装桌面端并挂载于 `~/Library/CloudStorage/GoogleDrive-<个人账号>/我的云端硬盘`                                                                                                                                                  | **不直接往桌面端挂载目录写 Restic 仓库**（避免客户端缓存打爆剩余 38GB 磁盘及引发同步锁竞争），改为 `rclone` 直传云端                                        |
| 已装工具          | `brew` (`/opt/homebrew/bin/brew`)、`sqlite3` (`/usr/bin/sqlite3`)、`zstd` (`/opt/homebrew/bin/zstd`)、`rsync` (`/usr/bin/rsync`)、`python3` (3.14.3，含标准库 `json`/`tomllib`，无 `PyYAML`)、`/usr/bin/ruby`（内置 Psych `YAML`） | 可直接复用系统 `sqlite3` 做在线热备，按格式分别用 `python3`（JSON/TOML）与 `/usr/bin/ruby`（YAML）做零外置依赖校验                                          |
| 待装工具          | `restic`、`rclone` 当前均未安装                                                                                                                                                                                                    | 实施第一步通过 `brew install restic rclone` 安装                                                                                                            |

### 2.2 `~/.runweave/settings.yaml` 实测路径契约

本机 `~/.runweave/settings.yaml`（`schemaVersion: 1`, `revision: 217`, `kind: stable`, `instanceId: stable`）显式声明了以下真实数据根目录，**备份与还原必须严格对齐这些字段，而非猜测路径**：

- `appServer.stateDirectory`: `/<source-home>/.runweave/app-server`
- `storage.browserProfileDirectory`: `/<source-home>/.runweave/browser-profile/<profile-id>`（**核心发现：该目录并非纯浏览器缓存，而是 Backend 业务主数据目录**）
- `storage.authStoreFile`: `.../browser-profile/<profile-id>/auth-store.json`
- `storage.terminalSessionStoreFile`: `.../browser-profile/<profile-id>/terminal-session-store.json`
- `storage.terminalQuickInputStoreFile`: `.../browser-profile/<profile-id>/terminal-quick-inputs.json`
- `storage.scheduledTasksDirectory`: `.../browser-profile/<profile-id>/scheduled-tasks`
- `storage.activityDirectory`: `/<source-home>/.runweave/activity`
- `storage.evolutionDirectory`: `/<source-home>/.runweave/evolution`
- `storage.experienceDirectory`: `/<source-home>/.runweave/experience`
- `storage.feishuDirectory`: `/<source-home>/.runweave/feishu`
- `agents.profiles` / `scheduledTasks.quickInputDefaults` / `desktop.browser.headerRules` / `desktop.tunnels` / `services.*`：均位于 `settings.yaml` 内。

### 2.3 全量资产分级清单（实测体积）

#### A. Runweave 核心资产（`~/.runweave`，有效约 **7.5GB**）

| 分类                    | 真实路径                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 实测体积                                                         | 写入特征            | 备份策略                                                                                                         | 新机还原策略标签                                                                       |
| :---------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- | :------------------ | :--------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| 核心配置                | `~/.runweave/settings.yaml`、`config.json`、`roles.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | ~17KB                                                            | 偶发覆写            | 拷贝到 staging + 语法校验                                                                                        | `rewrite-home-path` + `merge-or-confirm`                                               |
| Backend 业务配置与状态  | `~/.runweave/browser-profile/<profile-id>/{scheduled-tasks,quality-workflow,task-supervision,terminal-scrollback,terminal-session-snapshots,terminal-text-attachments,terminal-tasks,device-monitor,execution-efficiency,task-handoff,daily-overview,runtime-status-triage,terminal-snapshot-shares}` 及核心 JSON（`auth-store.json`、`terminal-session-store.json`、`terminal-quick-inputs.json`、`agent-team-model-settings.json`、`agent-provider-catalogs.json`、`app-server-event-cursors.json`、`connection-identity.json`、`session-store.json`） | ~620MB                                                           | 持续/高频更新       | JSON 校验；目录由 Restic 直接增量扫描                                                                            | `rewrite-home-path`（`terminal-session-store.json`、`scheduled-tasks`）/ `direct-copy` |
| 独立代码 Review 报告    | `~/.runweave/browser-profile/<profile-id>/terminal-code-reviews/*/{input,output}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 剔除 `saved/` 后数十 MB（原目录 7.3GB 主要为 `saved/` 仓库副本） | 写入后基本静态      | 纳入目录并排除 `terminal-code-reviews/*/saved/`                                                                  | `direct-copy`                                                                          |
| Backend 活跃 SQLite     | `~/.runweave/browser-profile/<profile-id>/{side-chats.sqlite,pr-watches.sqlite}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | ~150KB                                                           | 运行中 WAL          | `sqlite3 .backup` + `quick_check`                                                                                | `stop-service-then-restore`                                                            |
| Agent Self-Evolution 库 | `~/.runweave/evolution/learning.sqlite`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | **1.1GB**                                                        | 运行中 WAL          | `sqlite3 .backup` + `quick_check`（排除 `repository-migrations/` 1.8GB 与 `tmp/`）                               | `stop-service-then-restore`                                                            |
| Activity 活动库         | `~/.runweave/activity/activity.sqlite`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | **973MB**                                                        | 运行中 WAL          | `sqlite3 .backup` + `quick_check`                                                                                | `stop-service-then-restore`                                                            |
| 项目经验（生产）        | `~/.runweave/experience/production/`（含 12 个项目库 + `_queue/store.sqlite`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | **~159MB**（其中 SQLite ~138MB）                                 | 高频实时写入 WAL    | 动态发现 `production/**/*.sqlite` 全部走 `.backup` + `quick_check`；其余文件直扫（排除 `beta/`、`development/`） | `stop-service-then-restore`                                                            |
| 知识收件箱（生产）      | `~/.runweave/knowledge-inbox/production/store.sqlite`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 6.5MB                                                            | SQLite              | `.backup` + `quick_check`（排除 `beta/`、`development/`、`dvs-*`）                                               | `stop-service-then-restore`                                                            |
| 日报与浏览记录          | `~/.runweave/daily-record/`（2.4GB）、`browse-record/`（573MB）、`browser-history/{sources,streams}/`（783MB）                                                                                                                                                                                                                                                                                                                                                                                                                                           | **~3.75GB**                                                      | 持续追加/定期产出   | Restic 直接扫描增量去重（排除 `browser-history/runtime/`）                                                       | `direct-copy`                                                                          |
| 研究与周报              | `~/.runweave/research/`（636MB）、`weekly-reports/`（312KB）、`experience-reviews/`（1.8MB）、`quality-workflow/`（41MB）、`data/`（52KB）、`feishu/`（12KB）、`codex-context/`（4KB）、`research-mcp/installation.json`                                                                                                                                                                                                                                                                                                                                 | **~680MB**                                                       | 低频新增            | Restic 直接扫描（排除 `research-mcp/releases/` 770MB）                                                           | `direct-copy`                                                                          |
| App Server 事件与状态   | `~/.runweave/app-server/{app-server-events.jsonl,app-server-thread-state.json}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | ~212MB                                                           | 持续追加 / 高频覆写 | `events.jsonl` 用 APFS `cp -c` 冻结到 staging；`thread-state.json` 做 JSON 校验后入库                            | `stop-service-then-restore`                                                            |

#### B. 外部原生 Agent 资产（有效约 **9.5GB**）

| Agent                                  | 纳入范围（真实路径）                                                                                                                                                                                                                                                                                                                | 实测有效体积 | 活跃 SQLite 处理                                                                                                                                                                                                                                                                       | 明确排除（节省空间/防冲突）                                                                                                                                                         |
| :------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Codex** (`~/.codex`)                 | `sessions/` (3.2G)、`archived_sessions/`、`generated_images/` (253M)、`plugins/` (176M)、`computer-use/` (65M)、`pr-recovery/` (25M)、`dictation-history/` (22M)、`history.jsonl` (13M)、`skills/` (10M)、`automations/`、`artifacts/`、`attachments/`、`config.toml`、`AGENTS.md`、`.codex-global-state.json`、`auth.json`、`.env` | **~7.1GB**   | `thread_history_1.sqlite` (3.0G)、`logs_2.sqlite` (85M)、`state_5.sqlite` (43M)、`.codex-global-state.sqlite` (~1M) 及 `sqlite/*.sqlite` (50M) 全部走 `.backup` + `quick_check`                                                                                                        | `packages/` (648M)、`cache/` (102M)、`tmp/` (19M)、`.tmp/`、`browser/`、`.playwright-mcp/`、`app-server-daemon/`、`app-server-control/`、`*.lock`、`*.tmp-*`、`config.toml.backup*` |
| **Gemini / Antigravity** (`~/.gemini`) | `antigravity-cli/brain/` (1.4G)、`antigravity-cli/conversations/` (743M, 233 个 `.db`)、`antigravity-cli/{history.jsonl,annotations,implicit}`、`antigravity/` (46M)、`config/` (2.2M)                                                                                                                                              | **~2.15GB**  | `conversation_summaries.db`（cli 7.8M + desktop 588K）及 `conversations/*.db`（合计 ~780MB）**全量统一走** `sqlite3 .backup` + `quick_check` 热备（不做 15 分钟/WAL 启发式筛选，彻底消除筛选后重入 WAL 漏备竞态）；仅对已成功热备的库将精确路径及同名 `-wal`/`-shm` 写入运行时排除列表 | `antigravity-cli/log/` (43M)、`antigravity-cli/cache/`、`antigravity-cli/builtin/`、`sandbox/`（**严禁**在静态排除规则中使用宽泛的 `*-wal`/`*-shm`）                                |
| **Pi** (`~/.pi`)                       | `agent/sessions/` (102M)、`context-mode/` (4.8M)、`agent/{extensions,missions,skills,prompts,settings.json,models-store.json,trust.json,recovery.jsonl,recovery.json}`                                                                                                                                                              | **~110MB**   | `context-mode/**/*.db`（4.8MB）**全量统一走** `sqlite3 .backup` + `quick_check` 热备，并将精确原路径及同名 `-wal`/`-shm` 写入运行时排除列表                                                                                                                                            | `packages/` (509M)、`agent/npm/` (240M)、`agent/bin/` (2.8M)、`backups/`                                                                                                            |
| **Claude Code** (`~/.claude`)          | `projects/` (63M)、`skills/` (23M)、`plugins/` (6.9M)、`file-history/` (3.1M)、`hooks/`、`settings.json`、`.claude.json`、`history.jsonl`                                                                                                                                                                                           | **~96MB**    | 无大 SQLite；JSON 配置文件做语法校验                                                                                                                                                                                                                                                   | `cache/`、`debug/`、`session-env/`、`sessions/`、`shell-snapshots/`、`settings.json.*backup*`                                                                                       |
| **Agents 共享** (`~/.agents`)          | `skills/` (29M)、`plugins/`、`comate.config.json`、`.skill-lock.json`                                                                                                                                                                                                                                                               | **~29MB**    | 无                                                                                                                                                                                                                                                                                     | `cache/`                                                                                                                                                                            |

> **总计有效资产**：约 **17.0GB**；开启 Restic `--compression auto`（zstd）与块级去重后，首次上传实际流量预计 **6–10GB**；后续每日增量预计 **几十 MB～几百 MB**。

---

## 3. 技术选型与架构设计

### 3.1 为什么选 `Restic + Rclone`（而不是 Kopia 或直写挂载目录）

1. **对当前 38Gi 剩余磁盘最友好**：`restic -r rclone:gdrive:...` 直接流式分块上传至 Google Drive，不在本地生成第二份 17GB 数据，也不依赖 Google Drive 桌面端本地缓存。
2. **纯 CLI、无常驻进程、对新机 Agent 最友好**：没有额外 GUI 守护进程；新电脑只需 `brew install restic rclone` + 一条 `restic restore` 命令即可把任意历史快照完整解包到指定目录，便于 Agent 接管后续还原。
3. **块级去重（CDC）完美适配 GB 级持续更新 SQLite**：`thread_history_1.sqlite` (3.0G)、`learning.sqlite` (1.1G)、`activity.sqlite` (973M) 经 `sqlite3 .backup` 导出后，Restic 仅上传变化的块；同一份结构化库连续每日备份不会重复占用数 GB 流量。
4. **端到端加密 + 内置完整性验证**：无需手工脱敏，云端全程密文存储，且 `restic check --read-data-subset` 可定期抽检远端数据包是否完好。

### 3.2 存储拓扑

```text
Google Drive（远端：gdrive:runweave-backup/）
├── README-HOW-TO-UNPACK.md          # 明文入口（不含密码）：给新电脑你或 Agent 看的解包引导
├── restore-unpack.sh                # 明文辅助脚本副本：新机一键校验并解包最新快照到本地目录
└── restic-repo/                     # Restic 加密去重仓库
    └── [每个 snapshot 内含完整路径视图]
        ├── <source-home>/.runweave/...         # 普通文件（排除活跃原 SQLite 与垃圾）
        ├── <source-home>/.codex/...
        ├── <source-home>/.claude/...
        ├── <source-home>/.gemini/...
        ├── <source-home>/.pi/...
        ├── <source-home>/.agents/...
        ├── <source-home>/.runweave-backup/{bin,config,templates}/  # 仅显式纳入脚本与模板（config/restic.password 排除）
        └── <source-home>/.runweave-backup/staging/               # 严禁放入 exclude.txt；运行期临时文件单独放 ~/.runweave-backup/tmp/
            ├── _meta/
            │   ├── MANIFEST.json    # 机器可读清单：原路径、还原策略、SQLite 映射、校验摘要
            │   └── RESTORE.md       # 给新电脑 Agent 逐步执行的还原 Runbook
            ├── _sqlite/             # 所有经过 sqlite3 .backup + quick_check 导出的干净 SQLite 副本
            │   ├── runweave/evolution/learning.sqlite
            │   ├── runweave/activity/activity.sqlite
            │   ├── runweave/experience/production/.../store.sqlite
            │   ├── runweave/browser-profile/<profile-id>/side-chats.sqlite
            │   ├── codex/thread_history_1.sqlite
            │   ├── codex/state_5.sqlite
            │   └── ...
            └── _frozen/             # APFS cp -c 冻结的大 JSONL 与语法校验通过的关键 JSON/YAML
                ├── runweave/settings.yaml
                ├── runweave/app-server/app-server-events.jsonl
                └── ...
```

### 3.3 持续写入数据的 4 重一致性保障机制

1. **全量 SQLite 在线热备 + 完好性门禁（消除 WAL 竞态）**：
   - 覆盖纳入范围内的**全部非空 SQLite 库**（经本机实测共 301 个具备 `SQLite format 3\0` 文件头的 `.sqlite`/`.sqlite3`/`.db` 文件，总计 **6.47GiB**；自动跳过 0 字节占位文件如 `terminal.db`、`scheduled-tasks.sqlite`）。**不做“近 15 分钟修改 / 存在 `-wal`”的活跃性筛选**，彻底杜绝发现阶段静止、Restic 读取前新开 WAL 提交导致丢记录的 TOCTOU 竞态。
   - 统一使用 `/usr/bin/sqlite3 -cmd ".timeout 10000" "<src>" ".backup '<dst>'"` 执行在线一致快照，不阻塞 Runweave / Codex / Antigravity 写入。
   - 导出后立刻执行 `sqlite3 "<dst>" "PRAGMA quick_check;"`；结果不为 `ok` 时重试最多 2 次（间隔 3 秒），仍失败则**记录告警并跳过该库（绝不把坏库送入快照）**，同时在 `MANIFEST.json` 的 `warnings` 中显式标记，进程最终以非零或部分成功状态上报。
   - **仅对已成功热备并校验通过的库**，将其精确原路径及同名 `-wal`/`-shm` 写入独立的 `~/.runweave-backup/tmp/runtime-exclude.txt`；静态 `exclude.txt` **严禁**使用宽泛的 `*-wal`/`*-shm` 规则，避免误排除未走热备的新建库 WAL。
2. **持续追加大 JSONL 瞬间冻结**：
   - 对 `app-server-events.jsonl`（211MB）在 macOS APFS 上用 `cp -c`（写时复制克隆，毫秒级完成、几乎零额外物理块占用）冻结至 `staging/_frozen/` 后备份，并将原路径写入 `tmp/runtime-exclude.txt`。
3. **关键配置按格式语法校验（零外置依赖）**：
   - 将关键配置拷贝至 `staging/_frozen/` 后，按文件格式调用本机已验证的原生解析器校验（撞上写入瞬间则间隔 1 秒重试最多 3 次，校验通过后把原路径加入 `tmp/runtime-exclude.txt`）：
     - **`.json`**（`config.json`、`terminal-session-store.json`、`terminal-quick-inputs.json`、`auth-store.json`、`app-server-thread-state.json`、`~/.claude/settings.json`、`~/.pi/agent/settings.json`）：`python3 -c 'import json, sys; json.load(open(sys.argv[1], "r", encoding="utf-8"))'`
     - **`.toml`**（`~/.codex/config.toml`）：`python3 -c 'import tomllib, sys; tomllib.load(open(sys.argv[1], "rb"))'`
     - **`.yaml` / `.yml`**（`~/.runweave/settings.yaml`）：`/usr/bin/ruby -rdate -ryaml -e 'd = YAML.safe_load(File.read(ARGV[0]), permitted_classes: [Date, Time]); raise "invalid yaml" unless d.is_a?(Hash) && d["schemaVersion"]'`（已在真实 `settings.yaml` `revision: 217` 上实测通过；不依赖未安装的 `PyYAML` 或 `yq`）。
4. **双模式运行（`daily` vs `cold`）**：
   - **`--mode daily`（日常热备，默认）**：服务照常运行，走上述热备 + 冻结 + 校验流程，打 tag `daily`；由 `launchd` 每日凌晨 `03:30` 自动执行。
   - **`--mode cold`（退机终极冷备）**：执行前硬校验 Runweave Backend / App Server / Electron 与 Codex / Claude / Pi / Antigravity 活跃写进程已停止（未停则中止并列出占用进程 PID，除非显式传 `--allow-active`），保证 100% 跨文件全局强一致，打 tag `cold,final-handback`。

### 3.4 磁盘空间守卫与并发控制

- **单实例锁**：通过 `mkdir ~/.runweave-backup/run.lock`（兼容 macOS 无 `flock` 场景，附带 PID 过期探测）防重叠执行。
- **磁盘剩余空间门禁**：脚本开始前用 `df -Pk "$HOME"` 检查可用空间：
  - 可用空间 `< 12GB` 时直接报错中止（防止把本机仅剩 38Gi 的系统盘撑满）；
  - 可用空间在 `12GB–20GB` 时输出警告但允许继续（因全量 301 个 SQLite 热备总计约 6.5GiB，可控）。
- **强制回收 staging 与 tmp**：通过 `trap cleanup EXIT INT TERM` 确保无论备份成功、失败还是中断，退出前必清空 `~/.runweave-backup/staging/` 与 `~/.runweave-backup/tmp/runtime-exclude.txt`。
- **Restic 缓存控制**：将 `RESTIC_CACHE_DIR` 固定在 `~/.runweave-backup/cache`，每次备份完成后运行 `restic cache --cleanup` 清理过期缓存。

---

## 4. 文件清单与职责边界

所有新建文件均位于本机用户目录 **`~/.runweave-backup/`** 与 **`~/Library/LaunchAgents/`**（不修改 Runweave 仓库代码）：

| 文件路径                                                  | 权限  | 职责                                                                                                                                                                                                                                                                                                                               |
| :-------------------------------------------------------- | :---- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `~/.runweave-backup/config/env.sh`                        | `600` | 定义 `RCLONE_REMOTE="gdrive"`、`RESTIC_REPOSITORY="rclone:gdrive:runweave-backup/restic-repo"`、`RESTIC_PASSWORD_FILE`、`MIN_FREE_GB=12`、保留策略参数等                                                                                                                                                                           |
| `~/.runweave-backup/config/restic.password`               | `600` | 仅存本机自动备份使用的强随机仓库密码（**严格排除在 Restic 备份与任何上传之外**；用户必须另行抄录到个人密码管理器）                                                                                                                                                                                                                 |
| `~/.runweave-backup/config/include.txt`                   | `644` | 需纳入快照的根目录精确列表（基于第 2.3 节盘点；对 `~/.runweave-backup` 仅列 `bin/`、`config/`、`templates/`，不笼统纳入根）                                                                                                                                                                                                        |
| `~/.runweave-backup/config/exclude.txt`                   | `644` | 静态排除规则（`dev-sessions`、`beta-pool`、`session-search`、`terminal-code-reviews/*/saved`、`packages`、`npm`、`cache`、`logs`、`*.lock*`、`config/restic.password`、`~/.runweave-backup/tmp`、`~/.runweave-backup/cache`、`~/.runweave-backup/logs`；**严禁排除 `~/.runweave-backup/staging` 且严禁全局通配 `*-wal`/`*-shm`**） |
| `~/.runweave-backup/config/sqlite-static.txt`             | `644` | 必走在线热备的固定 SQLite 清单（`learning.sqlite`、`activity.sqlite`、`side-chats.sqlite`、`pr-watches.sqlite`、`knowledge-inbox/production/store.sqlite`、`thread_history_1.sqlite`、`logs_2.sqlite`、`state_5.sqlite`、`.codex-global-state.sqlite`、两个 `conversation_summaries.db`）                                          |
| `~/.runweave-backup/templates/RESTORE.md.tmpl`            | `644` | 每次快照动态渲染生成 `staging/_meta/RESTORE.md` 的模板                                                                                                                                                                                                                                                                             |
| `~/.runweave-backup/bin/backup.sh`                        | `755` | 主执行脚本：参数解析（`--mode daily\|cold`、`--dry-run`、`--skip-prune`）→ 锁与磁盘检查 → SQLite 热备+`quick_check` → 冻结 JSONL 与校验配置 → 生成 `MANIFEST.json` & `RESTORE.md` → `restic backup` → 保留策略 `forget --prune` → 更新远端明文引导 `README-HOW-TO-UNPACK.md` → 写入 `logs/last-run.json`                           |
| `~/.runweave-backup/bin/restore-unpack.sh`                | `755` | 新机解包脚本：检查 `restic`/`rclone` → 列出快照 → 将指定快照（默认 `latest`）解包到用户指定目录（默认 `~/runweave-restore-staging`）→ 校验 `MANIFEST.json` 与 `RESTORE.md` 存在并打印给 Agent 的启动提示词                                                                                                                         |
| `~/.runweave-backup/bin/verify-backup.sh`                 | `755` | 定期/手动验收脚本：执行 `restic check --read-data-subset=2%` + 随机抽取 1 个 SQLite 与 1 个配置解包到 `/tmp` 做 `PRAGMA quick_check` 验证可真还原                                                                                                                                                                                  |
| `~/Library/LaunchAgents/com.runweave.gdrive-backup.plist` | `644` | macOS `launchd` 定时任务：每天 `03:30` 运行 `backup.sh --mode daily`（合盖休眠后唤醒时自动补跑），日志输出到 `~/.runweave-backup/logs/launchd.log`                                                                                                                                                                                 |

---

## 5. 核心数据契约（面向新机 Agent 还原）

### 5.1 `MANIFEST.json` 结构契约

每次备份自动生成至 `staging/_meta/MANIFEST.json`，字段固定如下：

```json
{
  "schemaVersion": 1,
  "generatedAt": "2026-12-01T19:30:00+08:00",
  "mode": "daily",
  "sourceMachine": {
    "hostname": "<old-mac-hostname>",
    "user": "<source-user>",
    "homeDir": "/path/to/source-user-home",
    "os": "macOS",
    "arch": "arm64",
    "runweaveSettingsRevision": 217,
    "runweaveBrowserProfileId": "<profile-id>"
  },
  "sqliteSnapshots": [
    {
      "originalPath": "/path/to/source-user-home/.runweave/evolution/learning.sqlite",
      "stagedRelPath": "_sqlite/runweave/evolution/learning.sqlite",
      "sizeBytes": 1140809728,
      "quickCheck": "ok",
      "restoreStrategy": "stop-service-then-restore"
    }
  ],
  "frozenFiles": [
    {
      "originalPath": "/path/to/source-user-home/.runweave/settings.yaml",
      "stagedRelPath": "_frozen/runweave/settings.yaml",
      "validated": true,
      "restoreStrategy": "rewrite-home-path"
    }
  ],
  "assetGroups": [
    {
      "id": "runweave-backend-profile",
      "sourceRoot": "/path/to/source-user-home/.runweave/browser-profile/<profile-id>",
      "restoreStrategy": "rewrite-home-path",
      "skipOnRestore": [
        "backend.lock.json",
        "installation-id",
        "runweave-hook-token"
      ]
    }
  ],
  "warnings": []
}
```

### 5.2 `RESTORE.md` 给新机 Agent 的执行契约

每次快照内的 `_meta/RESTORE.md` 必须明确规定新机 Agent 的 6 步标准动作（禁止 Agent 盲目 `cp -r` 覆盖新机）：

1. **只读探测与计划确认**：读取 `MANIFEST.json`，对比 `sourceMachine.homeDir`（`$SOURCE_HOME`）与新机 `$HOME`；列出将还原的分组、目标路径、是否会覆盖新机已有文件，**先向用户展示计划并获确认后再写入**。
2. **先停服再动库**：还原前先停止新机的 Runweave 服务（`rw server stop` 或退出桌面端）以及 Codex / Claude / Pi / Antigravity 后台进程，并对新机已有 `~/.runweave`、`~/.codex` 等目录先做原地备份（`*.pre-restore-<timestamp>`）。
3. **路径重映射（`rewrite-home-path`）**：
   - 将 `settings.yaml`、`terminal-session-store.json`、`scheduled-tasks/` 内的旧绝对路径 `$SOURCE_HOME` 替换为新机 `$HOME`；
   - `settings.yaml` 中旧机特定内网 IP/SSH 隧道/本机 `codesignIdentity`/过期 `cli.profiles.local` token 需提示用户按需核对或保留。
4. **SQLite 权威源优先**：所有在 `MANIFEST.json#sqliteSnapshots` 登记的库，一律从 `_sqlite/` 还原至目标路径，并删除目标目录残留的旧 `-wal`/`-shm` 文件，落盘后再执行 `sqlite3 <target> "PRAGMA quick_check;"` 复验。
5. **配置文件差异合并（`merge-or-confirm`）**：对新机可能已初始化的 `~/.codex/config.toml`、`~/.claude/settings.json`、`~/.pi/agent/settings.json`、`~/.runweave/settings.yaml`，展示关键差异后合并，不覆盖新机刚生成的登录态/机器 ID（如 `installation-id`、`backend.lock.json`）。
6. **还原后验收**：重启 Runweave，确认定时任务、快捷指令、`experience` 项目经验检索、`evolution`、以及原生 Agent 历史可正常读取，并触发重建 `session-search` 派生索引。

### 5.3 保留与清理策略（`restic forget --prune`）

- 保留最近 **7 次日常快照**（`--keep-daily 7`）
- 保留最近 **4 周的周快照**（`--keep-weekly 4`）
- **所有带 `cold` 或 `final-handback` 标签的快照永久保留**（`--keep-tag cold --keep-tag final-handback`），防止退机终极冷备被自动裁剪。

---

## 6. 分阶段实施任务

### 阶段 1：安装工具与打通 Google Drive 远端

- [ ] **1.1 安装 CLI 工具**：
  ```bash
  brew install restic rclone
  ```

  - **预期输出**：`restic version` 与 `rclone version` 均正常返回版本号。
- [ ] **1.2 配置 Rclone Google Drive remote**：
  ```bash
  rclone config
  ```

  - 新建名为 `gdrive` 的 remote（类型选 `drive`，scope 选 `drive` 完整读写权限，完成浏览器 OAuth 授权）。
  - **验证命令**：`rclone lsd gdrive:` 能列出个人 Google Drive 根目录，且 `rclone mkdir gdrive:runweave-backup` 成功退出码为 0。
- [ ] **1.3 初始化 Restic 仓库与密码文件**：
  - 创建 `~/.runweave-backup/config/`（权限 `700`）。
  - 生成高强度随机密码写入 `~/.runweave-backup/config/restic.password`（权限 `600`），**立即请用户抄录一份到个人密码管理器/手机备忘录**。
  - 初始化仓库：
    ```bash
    restic -r rclone:gdrive:runweave-backup/restic-repo --password-file ~/.runweave-backup/config/restic.password init
    ```
  - **预期输出**：输出 `created restic repository <id> at rclone:gdrive:runweave-backup/restic-repo`，`rclone lsd gdrive:runweave-backup/restic-repo` 可见 `data/ keys/ locks/ snapshots/`。

### 阶段 2：编写备份规则、脚本与自描述模板

- [ ] **2.1 写入配置文件**：
  - 创建 `~/.runweave-backup/config/env.sh`、`include.txt`、`exclude.txt`、`sqlite-static.txt`，所有路径严格对照第 2.3 节实测清单：
    - `include.txt` 对备份工程自身仅显式纳入 `~/.runweave-backup/bin`、`~/.runweave-backup/config`、`~/.runweave-backup/templates`；
    - `exclude.txt` 显式排除 `~/.runweave-backup/config/restic.password`、`~/.runweave-backup/tmp`、`~/.runweave-backup/cache`、`~/.runweave-backup/logs`，**严禁将 `~/.runweave-backup/staging` 写入 `exclude.txt`**（Restic 中 `--exclude-file` 优先级高于显式位置参数，排除父目录会静默过滤 `_meta`/`_sqlite`/`_frozen`）；同时**严禁**写入全局 `*-wal` / `*-shm` 通配规则。
- [ ] **2.2 实现 `~/.runweave-backup/bin/backup.sh`**：
  - 实现单实例锁 + `df` 剩余磁盘 ≥ 12GB 守卫 + `trap cleanup EXIT`（清理 `staging/` 与 `tmp/runtime-exclude.txt`）。
  - 实现全量 SQLite 热备阶段（不做活跃性筛选，根除 TOCTOU 漏备）：
    - 合并 `sqlite-static.txt` 固定清单与全纳入根目录扫描结果（排除静态忽略目录后，发现全部非空且带 `SQLite format 3\0` 文件头的 `*.sqlite` / `*.sqlite3` / `*.db`，涵盖 `experience/production/**/*.sqlite`、`~/.codex/sqlite/*.sqlite`、`~/.gemini/{antigravity-cli,antigravity}/conversations/*.db`、`~/.pi/context-mode/**/*.db` 等，自动跳过 0 字节占位文件）；
    - 逐库执行 `sqlite3 -cmd ".timeout 10000" "$src" ".backup '$dst'"` + `PRAGMA quick_check;`（失败重试最多 2 次）；仅在校验返回 `ok` 后，将该库精确原路径及同名 `-wal`/`-shm` 写入 `~/.runweave-backup/tmp/runtime-exclude.txt`。
  - 实现 JSONL 冻结（`cp -c`）与核心配置按格式语法校验（`.json` 用 `python3` `json.load`、`.toml` 用 `python3` `tomllib.load`、`.yaml` 用 `/usr/bin/ruby -rdate -ryaml` `YAML.safe_load(..., permitted_classes: [Date, Time])` 并校验 `schemaVersion`；失败重试 3 次，仍失败记录告警并跳过；通过后将原路径写入 `tmp/runtime-exclude.txt`）。
  - 生成 `staging/_meta/MANIFEST.json` 与渲染 `staging/_meta/RESTORE.md`。
  - 执行 `restic backup --compression auto --exclude-caches --files-from include.txt --exclude-file exclude.txt --exclude-file ~/.runweave-backup/tmp/runtime-exclude.txt --tag "$MODE" ~/.runweave-backup/staging/_meta ~/.runweave-backup/staging/_sqlite ~/.runweave-backup/staging/_frozen`。
  - **快照内容硬断言**：紧随 `restic backup` 解析本次新快照 ID，执行 `restic ls <snapshot-id>` 校验快照中**必须存在** `_meta/MANIFEST.json`、`_meta/RESTORE.md`、`_frozen/runweave/settings.yaml` 及本次全部已热备的 `_sqlite/` 条目；任一缺失则立即返回非 0 退出码并中止后续 prune。
  - 执行 `restic forget --prune`（遵守第 5.3 节策略，冷备 tag 永不删除）与 `restic cache --cleanup`。
  - 将最新 `README-HOW-TO-UNPACK.md` 与 `restore-unpack.sh` 通过 `rclone copyto` 同步至 `gdrive:runweave-backup/` 根目录。
  - 将本次统计（耗时、快照 ID、成功/失败 SQLite 数、告警列表、退出码）写入 `~/.runweave-backup/logs/last-run.json`。
- [ ] **2.3 实现 `restore-unpack.sh` 与 `verify-backup.sh`**：
  - `restore-unpack.sh` 负责新机检查环境、支持交互输入密码或指定密码文件、将目标快照解包到 `~/runweave-restore-staging` 并输出给新机 Agent 的标准指令。
  - `verify-backup.sh` 负责校验远端仓库结构与真实抽样还原测试。

### 阶段 3：首次演练、全量基线备份与沙箱还原验收

- [ ] **3.1 Dry-run 预演**：
  ```bash
  ~/.runweave-backup/bin/backup.sh --mode daily --dry-run
  ```

  - **预期输出**：列出热备 SQLite 清单、校验通过的配置文件、预估扫描文件与排除项生效（确认 `terminal-code-reviews/*/saved/`、`session-search/`、`dev-sessions/`、`packages/`、`restic.password` 均未命中），磁盘余量检查通过，退出后 `staging/` 已清空。
- [ ] **3.2 执行首次全量基线备份**：
  ```bash
  ~/.runweave-backup/bin/backup.sh --mode daily
  ```

  - **预期输出**：退出码 0；`restic snapshots` 可见首条带 `daily` tag 的快照；`logs/last-run.json` 中 `warnings` 为空（或仅含已确认的非关键项）；`df -h /` 确认剩余磁盘空间未异常下降（staging 已回收）。
- [ ] **3.3 沙箱真还原验收（关键！证明不是“假备份”）**：
  ```bash
  ~/.runweave-backup/bin/verify-backup.sh
  ```

  - 在 `/tmp/runweave-restore-smoke` 解包 `_meta/MANIFEST.json`、`_meta/RESTORE.md`、`_frozen/runweave/settings.yaml` 及至少 3 个关键热备 SQLite（`learning.sqlite`、`activity.sqlite`、`experience/production/<repository-id>/store.sqlite` 或 `state_5.sqlite`）。
  - **预期输出**：
    - `MANIFEST.json` 可被 `python3 -m json.tool` 正常解析；
    - 抽检 SQLite 均通过 `PRAGMA quick_check`（返回 `ok`）且核心表行数 > 0；
    - `restic check --read-data-subset=2%` 返回 `no errors were found`；
    - 确认 `restic ls latest | grep restic.password` **无任何输出**（密码未误入仓库）；
    - 验证结束后清理 `/tmp/runweave-restore-smoke`。
- [ ] **3.4 验证增量效果**：
  - 紧接着第二次运行 `backup.sh --mode daily`，确认因 CDC 块级去重，本次实际新增上传体积远小于首轮（通常几十 MB 级别，耗时数分钟内完成）。

### 阶段 4：接入 macOS `launchd` 定时自动备份

- [ ] **4.1 安装并加载 `~/Library/LaunchAgents/com.runweave.gdrive-backup.plist`**：
  - 配置每日 `03:30` 执行 `~/.runweave-backup/bin/backup.sh --mode daily`；设置 `PATH` 包含 `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`。
  - 加载：`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.runweave.gdrive-backup.plist`
- [ ] **4.2 手动触发一次 `launchd` 验证环境隔离**：
  - 运行 `launchctl kickstart -k gui/$(id -u)/com.runweave.gdrive-backup`
  - **验证**：查看 `~/.runweave-backup/logs/launchd.log` 与 `last-run.json`，确认在非交互 shell 环境下（无 `~/.zshrc`）也能正常找到 `restic`/`rclone`/`sqlite3` 并成功完成。

---

## 7. 退机归还当天操作清单（终极冷备）

1. **停掉全部写入源**：
   - 退出 Runweave 桌面端并执行 `rw server stop`（确认无 `backend`/`app-server` 残留进程）；
   - 退出 Codex、Claude Code、Pi、Antigravity 等 Agent 进程。
2. **跑一次终极冷备**：
   ```bash
   ~/.runweave-backup/bin/backup.sh --mode cold
   ```

   - 确认输出快照带 `cold,final-handback` 标签且退出码为 0。
3. **最终远端验货**：
   - 运行 `~/.runweave-backup/bin/verify-backup.sh` 确认最新冷备快照可解包、SQLite `quick_check` 全绿；
   - 在手机或浏览器打开个人 Google Drive，确认 `runweave-backup/README-HOW-TO-UNPACK.md` 与 `restic-repo/snapshots/` 均有当天最新时间戳；
   - **二次确认 Restic 仓库密码已独立保存在新机可访问的个人密码库中**（离开这台电脑后唯一无法找回的东西就是密码）。
4. **安全退机**：
   - 卸载 `launchd` 任务并退出个人 Google Drive 桌面端、删除本机 `~/.config/rclone/rclone.conf` 与 `~/.runweave-backup/config/restic.password`，再按公司流程抹盘归还。

---

## 8. 风险点与应对

| 风险                                        | 后果                                                      | 缓解措施                                                                                                                                                                                    |
| :------------------------------------------ | :-------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **忘记 Restic 仓库密码**                    | Google Drive 里所有快照永久无法解密                       | 阶段 1.3 硬门禁要求抄录到独立密码管理器；`README-HOW-TO-UNPACK.md` 中只写“密码存放位置提示”，绝不写密码本身                                                                                 |
| **磁盘余量（38Gi）被热备 staging 打满**     | 备份失败甚至影响 Runweave/系统运行                        | 入口硬检查剩余空间 `< 12GB` 即中止；`trap` 强制清理 staging；大 JSONL 使用 APFS `cp -c` 零额外块克隆；排除 7GB `terminal-code-reviews/*/saved/` 与 1.8GB `evolution/repository-migrations/` |
| **热备时 SQLite 长事务锁超时**              | 单个库 `.backup` 失败                                     | `sqlite3` 设置 `.timeout 10000` 并最多重试 2 次；校验失败跳过该库、保留云端历史好版本并写入告警；退机日冷备彻底消除锁竞争                                                                   |
| **Google Drive OAuth Token 失效或网络抖动** | 夜间定时任务连续静默失败                                  | `rclone` 自带断点重试；`logs/last-run.json` 持久化最近状态，支持后续接入系统通知或 Runweave 异常大盘巡检                                                                                    |
| **新旧机器的用户名不同**                    | 直接拷回 `settings.yaml` / `scheduled-tasks` 导致路径报错 | `MANIFEST.json` 记录原 `$HOME` 与 `rewrite-home-path` 策略，`RESTORE.md` 强制要求新机 Agent 先路径重映射再启服                                                                              |
| **新机已有初始化配置被直接覆盖**            | 丢掉新机登录态或设备 ID                                   | `RESTORE.md` 强制要求新机 Agent 先原地备份目标目录，并跳过 `backend.lock.json`、`installation-id`、`runweave-hook-token` 等机器专属标识                                                     |
