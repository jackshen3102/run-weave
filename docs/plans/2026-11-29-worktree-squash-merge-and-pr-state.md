# Worktree Squash Merge 合入识别与 PR 状态补全实施计划

> 场景与成功标准：当开发者通过 `gh pr merge --squash`（或内部 Codebase Squash MR）将子 Worktree 分支合并进主分支后，即使本地分支包含多个历史提交导致 `git merge-base --is-ancestor` 返回 `false`，Runweave 也能通过纯只读 `git patch-id --stable` 整分支补丁等价校验与可选的 GitHub PR 已合并快照核验，准确识别该子 Worktree 为 `mergedIntoBase = true` 并填实 `prState / prNumber / prUrl`，使其正常解锁置顶热槽位原地 `recycle`、未置顶目录一键/自动安全清理，并按已核验的 `HEAD` SHA 安全删除旧本地分支。

---

## 1. 背景、目标与非目标

### 背景与真实问题定位

`#1106`（参见 [2026-11-28-worktree-lifecycle-cleanup-and-recycle.md](./2026-11-28-worktree-lifecycle-cleanup-and-recycle.md)）落地了 Worktree 治理、批量清理与置顶热槽位 `recycle`，但在线上日常使用中暴露出一个直接阻断闭环的缺口：

1. 日常交付统一采用 **Squash Merge**（`gh pr merge --squash`），主分支生成全新单提交 SHA，原分支的多个本地提交在 Git DAG 中不是 `origin/main` 的祖先；
2. [worktree-governance.ts](../../backend/src/terminal/workspace-service/worktree-governance.ts)、[worktree-recycle.ts](../../backend/src/terminal/workspace-service/worktree-recycle.ts) 与 [worktree-deletion.ts](../../backend/src/terminal/workspace-service/worktree-deletion.ts) 目前仅调用 `git merge-base --is-ancestor`，并将 `prState` 留为硬编码 `"unknown"` 占位，导致本机已完成 Squash 合并的干净目录（如 `wt-pr-watch`、`wt-pr-wt1`、`wt-worktree-setup`）全部永久卡在 `bucket = "active"`（`blockReason = "仍有未合入主分支的提交"`、`canSafeDelete = false`、`canRecycle = false`）；
3. 清理已 Squash 合并的旧本地分支时，`git branch -d` 同样只认祖先关系而静默失败，导致已合并分支残留。

### 目标

1. **三层渐进式安全合入判定（零写入、跨托管平台可用）**：
   - **第 1 层（Git 祖先快路径）**：`git merge-base --is-ancestor <head> <baseCommit>` 命中时直接返回 `{ merged: true, mode: "ancestor" }`；
   - **第 2 层（纯本地只读 `patch-id` 整分支 Squash 等价校验）**：零网络、不向 `.git/objects` 写入任何临时对象，同时兼容 GitHub 与 `code.byted.org` 等非 GitHub 仓库。计算 `mergeBase = git merge-base <baseCommit> <head>`，若 `git diff <mergeBase> <head>` 为空树（净改动为零）或 `git diff <mergeBase> <head> | git patch-id --stable` 命中 `git log -p <mergeBase>..<baseCommit> | git patch-id --stable` 集合（限定有界窗口，如最近 200 个基线提交），返回 `{ merged: true, mode: "squash_patch_equivalent" }`；
   - **第 3 层（GitHub PR 状态补全与冲突改写合入兜底）**：当仓库配置了合法 GitHub `origin / upstream` 且本机 `gh` 可用时，按父仓库维度带内存 TTL 缓存（默认 60 秒）批量拉取关联 PR 状态，填实 `WorktreeGovernanceItem` 的 `prState`（`"open" | "merged" | "closed" | "none" | "unknown"`）、`prNumber` 与 `prUrl`；若某分支关联 PR 为 `MERGED` 且远端记录的 `headRefOid === context.head`（证明合并后本地无新增未推送提交），即使线上合并时解过冲突导致 `patch-id` 变化，也安全判定 `{ merged: true, mode: "github_pr_head_matched" }`。
2. **打通治理扫描、原地 `recycle` 与安全删除全链路**：
   - 治理面板、`worktree-create-preview` 的 `recyclableSlots`、`WorktreeRecycleService.recycle()` 与 `TerminalWorktreeDeletionService.resolveSafeTarget()` 统一复用上述合入判定器；
   - 在 `recycle`（`deletePreviousBranch !== false`）与安全删除（`deleteMergedBranch === true` 且非未合并强删）删除旧本地分支时：先尝试 `git branch -d -- <branch>`；若因 Squash Merge 被拒绝，**仅当当前调用栈已在父项目互斥锁内确认该分支当前指向的 SHA 等于刚通过合入校验的 `<verifiedHeadSha>`** 时，执行 `git update-ref -d refs/heads/<branch> <verifiedHeadSha>` 原子比较并删除，绝不无条件使用 `git branch -D`。
3. **前端治理视图展示真实 PR 状态徽标**：
   - 在桌面 Worktree 整理面板与新建/复用弹窗的槽位列表中，展示已回填的 `PR #N · 已合并 / 开放 / 已关闭` 徽标与外链，消除永久 `"unknown"` 盲区。

### 非目标（不做什么）

- **不做「从 GitHub PR 编号检出新建/复用 Worktree」、Fork PR `untrustedSource` 门禁或子 Context 自定义 `baseBranch`**（本机实测最近 100 个 PR 无外部他人 PR、无 Fork PR、无非 `main` 基准，且内部多人仓位于 `code.byted.org`）。
- **绝不对 `forceConfirmedProjectIds` 强删的未合入脏目录自动删除本地分支**：未通过合入校验的本地分支始终保留，绝不调用 `git branch -D` 或跳过 SHA 核验的 `update-ref -d`。
- **不让 `gh` CLI 离线、未登录或非 GitHub 远端阻塞治理接口**：第 3 层失败或超时时静默降级为纯本地第 1+2 层结果（非 GitHub 远端标 `prState: "none"`，GitHub 查询失败标 `prState: "unknown"`）。
- **不新增单元测试文件**。

---

## 2. 核心流程与判定契约

### 2.1 三层合入判定与安全删分支流程

```mermaid
flowchart TD
    Start["输入: parentPath, branch, headSha, baseCommit"] --> CheckValid{"headSha 与 baseCommit 均存在且非浅克隆?"}
    CheckValid -->|"否"| Unknown["返回 merged = null (保护不删)"]
    CheckValid -->|"是"| Layer1{"第 1 层: merge-base --is-ancestor?"}

    Layer1 -->|"是"| MergedAnc["merged = true (mode = ancestor)"]
    Layer1 -->|"否"| CalcMB["计算 mergeBase = git merge-base baseCommit headSha"]
    CalcMB --> HasMB{"存在共同祖先且 baseCommit..mergeBase 提交数 <= 200?"}

    HasMB -->|"是"| Layer2{"第 2 层: diff(mergeBase, headSha) 为空 或 patch-id 命中 mergeBase..baseCommit?"}
    HasMB -->|"否"| Layer3Check
    Layer2 -->|"命中"| MergedPatch["merged = true (mode = squash_patch_equivalent)"]
    Layer2 -->|"未命中"| Layer3Check{"第 3 层: GitHub 远端且存在分支 PR 快照?"}

    Layer3Check -->|"PR state == MERGED 且 headRefOid == headSha"| MergedPr["merged = true (mode = github_pr_head_matched)"]
    Layer3Check -->|"PR OPEN / headRefOid 不一致 / 非 GitHub"| Unmerged["merged = false (保护不删)"]

    MergedAnc --> BranchDel["需要删旧本地分支时: 先试 git branch -d"]
    MergedPatch --> BranchDel
    MergedPr --> BranchDel
    BranchDel -->|"Squash 分支被 -d 拒绝"| SafeRefDel["互斥锁内核对 refs/heads/branch 当前 SHA == headSha 后执行 git update-ref -d refs/heads/branch headSha"]
```

### 2.2 数据结构与内部接口约定

共享合同 [packages/shared/src/terminal/project-context.ts](../../packages/shared/src/terminal/project-context.ts) **无需破坏性变更**（`WorktreeGovernanceItem` 与 `RecyclableWorktreeSlot` 已预留 `prState`、`prNumber`、`prUrl` 字段）。在后端新建独立判定模块 `backend/src/terminal/workspace-service/worktree-merge-detector.ts`：

```ts
export type WorktreeMergeProofMode =
  | "ancestor"
  | "empty_diff"
  | "squash_patch_equivalent"
  | "github_pr_head_matched";

export interface BranchPullRequestSnapshot {
  prState: WorktreePrState; // "open" | "merged" | "closed" | "none" | "unknown"
  prNumber: number | null;
  prUrl: string | null;
  headRefOid: string | null;
}

export interface WorktreeMergeVerdict {
  mergedIntoBase: boolean | null;
  proofMode: WorktreeMergeProofMode | null;
  pr: BranchPullRequestSnapshot;
}
```

#### 关键边界与预算规则

1. **零副作用 `patch-id` 计算**：
   - 使用两阶段管道或进程流，不落盘临时文件、不调用 `git commit-tree` 写松散对象：
     - 目标分支补丁指纹：`git -C <parentPath> diff --binary <mergeBase> <headSha> -- | git patch-id --stable`（若 `diff` 输出字节长度为 0，说明 `<headSha>` 与 `<mergeBase>` 内容树完全一致，直接判 `empty_diff` 已合入）；
     - 基线窗口指纹缓存：按 `(parentPath, baseCommit, mergeBase)` 在单次 `inspect()` 内去重，最多扫描 `git -C <parentPath> rev-list --count <mergeBase>..<baseCommit>` 不超过 `200` 个提交（超出 `200` 时跳过全量 `log -p` 避免大仓库 I/O 尖峰，转由第 1 层或第 3 层判断），`maxBuffer` 设为 `32 MiB`、超时 `8_000ms`。
2. **GitHub PR 批量快照查询与缓存**：
   - 抽取 [gh-reader.ts](../../backend/src/pr-watch/gh-reader.ts) 的 GitHub 远端识别与受控环境变量执行器（不透传无关凭据，超时 `8_000ms`）；
   - 当仓库远端为 `code.byted.org` 等非 GitHub 主机时，不启动 `gh` 子进程，直接返回 `{ prState: "none", prNumber: null, prUrl: null, headRefOid: null }`；
   - 当远端为 GitHub 时，按 `(repoNameWithOwner)` 做 **60 秒内存缓存**（带 in-flight Promise 合并防并发风暴），单次调用 `gh pr list --repo <repo> --state all --limit 100 --json number,url,state,headRefName,headRefOid,isCrossRepository` 建立同仓 `headRefName -> 最新 PR` 映射（过滤掉 `isCrossRepository === true` 的同名外部自分支，防止外部同名分支 PR 伪造本仓合入状态！）；
   - 若某本地分支存在多条同名历史 PR：优先展示 `OPEN` PR（此时即使旧同名分支合并过，若新提交 `headRefOid` 未合并，`mergedIntoBase` 仍为 `false`）；无 `OPEN` 时取匹配 `headRefOid === headSha` 的 `MERGED` PR，否则取最近更新的一条用于展示 `prState`（若 `headRefOid !== headSha`，绝不用该 PR 证明 `mergedIntoBase = true`）。
3. **原子条件删除已合入本地分支（`deleteVerifiedMergedLocalBranch`）**：
   - 仅当 `verdict.mergedIntoBase === true` 且目标 `branch` 非空、不等于主分支、未被其他 Worktree 检出时调用；
   - 先执行 `git -C <parentPath> branch -d -- <branch>`；
   - 若退出非 0 且 `verdict.proofMode` 为 `"empty_diff" | "squash_patch_equivalent" | "github_pr_head_matched"`，执行 `git -C <parentPath> update-ref -d "refs/heads/${branch}" "${verifiedHeadSha}"`：Git 底层会在引用锁内校验当前 `refs/heads/<branch>` 是否严格等于 `<verifiedHeadSha>`，若并发产生了新提交则原子失败拒绝删除，杜绝误删未合入代码。

---

## 3. 修改与新增文件清单

| 文件路径                                                                                                       | 操作 | 职责说明                                                                                                                                                   |
| :------------------------------------------------------------------------------------------------------------- | :--- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend/src/pr-watch/gh-reader.ts`                                                                            | 修改 | 导出纯只读的 GitHub 仓库识别与同仓分支 PR 批量读取 helper（过滤 `isCrossRepository`，复用既有受控 `gh` 执行器）                                            |
| `backend/src/terminal/workspace-service/worktree-merge-detector.ts`                                            | 新建 | 实现三层合入判定（`is-ancestor` → 只读 `patch-id --stable` → 同仓 `MERGED` PR `headRefOid` 精确匹配）、60s PR 快照缓存与 `deleteVerifiedMergedLocalBranch` |
| `backend/src/terminal/workspace-service/worktree-governance.ts`                                                | 修改 | 接入 `worktree-merge-detector`，填实 `WorktreeGovernanceItem` 与 `recyclableSlots` 的 `prState / prNumber / prUrl` 及 Squash 合入态                        |
| `backend/src/terminal/workspace-service/worktree-recycle.ts`                                                   | 修改 | `recycle()` 对当前槽位与已有同名目标分支改用三层合入判定；`deletePreviousBranch` 接入 `deleteVerifiedMergedLocalBranch`                                    |
| `backend/src/terminal/workspace-service/worktree-deletion.ts`                                                  | 修改 | `resolveSafeTarget({ rejectIfUnmerged: true })` 改用三层合入判定；非强删已合入路径的 `deleteMergedBranch` 接入 `deleteVerifiedMergedLocalBranch`           |
| `frontend/src/components/terminal/workspace/worktree-governance-dialog.tsx`（及 `worktree-create-dialog.tsx`） | 修改 | 在治理列表与可复用槽位行展示 `PR #N` 状态标签与外链（`prState === "none" \| "unknown"` 时不渲染噪音徽标）                                                  |
| `docs/architecture/terminal-worktree-context.md`                                                               | 修改 | 更新合入判定口径（含 Squash Merge 补丁等价与 PR SHA 核验）及已验证 SHA 绑定删分支说明                                                                      |
| `docs/testing/terminal/worktree-governance-and-recycle.testplan.yaml`                                          | 修改 | 新增 `WTGOV-013`（Squash Merge `patch-id` 识别与槽位复用/删分支）与 `WTGOV-014`（GitHub PR 状态回填、冲突改写合并兜底与非 GitHub 优雅降级）                |

---

## 4. 高风险点与回滚策略

1. **绝不误把未合入改动判成已合入（最高安全红线）**：
   - `patch-id` 比对的是**整条分支相对 `mergeBase` 的完整合并补丁**（`git diff <mergeBase> <head>`），而非单个历史 commit：若分支有 3 个提交而主分支只 cherry-pick 了其中 1 个，整分支 diff 的 `patch-id` 不会命中，安全保持 `mergedIntoBase = false`；
   - 第 3 层 GitHub PR 兜底强制同时满足 `!isCrossRepository && state === "MERGED" && headRefOid === headSha`：PR 合并后只要本地在同分支多提交了哪怕 1 个未合并 commit，`headRefOid !== headSha` 立即阻断合入判定。
2. **大仓库 Git 性能保护**：
   - `mergeBase..baseCommit` 超过 200 个提交时不执行 `git log -p` 全量扫描；PR 列表按仓库 60 秒缓存且 `gh` 超时硬限制 8 秒，不进入 3 秒高频 `GET /contexts` 接口（仅在 `worktree-governance`、`worktree-create-preview`、`recycle` 与 `delete` 调用时运行）。
3. **兼容与回滚**：
   - 无数据库迁移、无共享 DTO 破坏性修改；回滚只需退回单次提交，已存在的 Worktree 目录与分支不受影响。

---

## 5. 验收标准与验证方式

### 静态与门禁检查

- [ ] `pnpm testplan:validate docs/testing/terminal/worktree-governance-and-recycle.testplan.yaml`
- [ ] `pnpm docs:check`、`pnpm architecture:check`
- [ ] `pnpm --filter @runweave/shared typecheck`、`pnpm --filter @runweave/backend typecheck`、`pnpm --filter ./frontend typecheck`、`pnpm lint`

### 行为验收清单（对应 [worktree-governance-and-recycle.testplan.yaml](../testing/terminal/worktree-governance-and-recycle.testplan.yaml) `WTGOV-013` ~ `WTGOV-014`）

- [ ] **`WTGOV-013`（多提交 Squash Merge 零网络识别、Recycle 与分支清理）**：在隔离临时 Git 仓库创建含 3 个提交的子 Worktree 分支，在主检出用 `git merge --squash` 合入 `origin/main` 并再向前追加无关提交；确认无 `gh` 网络时 `GET /worktree-governance` 仍返回 `mergedIntoBase: true`、`canSafeDelete: true`、`canRecycle: true`；对其执行 `recycle`（`deletePreviousBranch: true`）切新分支后，原 Squash 分支被 `update-ref -d` 精准清理；而在已 Squash 分支上再追加 1 个未合并提交后，确认立即变回 `mergedIntoBase: false` 且拒绝安全删除与 `recycle`。
- [ ] **`WTGOV-014`（GitHub PR 状态回填、冲突改写合入兜底与非 GitHub 降级）**：在受控 `gh` 桩或真实隔离仓库下，验证 `OPEN` / `MERGED`（含合并解冲突导致 `patch-id` 变化但 `headRefOid === head`）/ 跨仓同名 Fork PR（`isCrossRepository: true` 必须忽略）/ `code.byted.org` 非 GitHub 远端四类场景的 `prState` 与 `mergedIntoBase` 判定完全符合契约，并在桌面整理弹窗通过 `$toolkit:playwright-cli` 核对 `PR #N` 标签渲染。
