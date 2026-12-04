# Backend

`backend/` 是 Runweave 的本机控制面：提供 HTTP/WebSocket API，管理 Terminal、
Activity、Evolution、认证与工作历史等运行时能力。

## 先看哪里

- 进程启动、HTTP 路由和 WebSocket 装配：`src/index.ts`
- 运行时服务组合与生命周期：`src/bootstrap/runtime-services.ts`
- 资源取得、启动失败回收与幂等关闭：`src/bootstrap/resource-scope.ts`
- Activity 存储与维护任务 owner：`src/activity/runtime.ts`；HTTP/WS owner：`src/server/transport-runtime.ts`
- HTTP 边界：`src/routes/`
- WebSocket 边界：`src/ws/`
- Terminal 运行时：`src/terminal/`
- Terminal 长文本文件、执行资格与交付恢复：[文本附件合同](docs/terminal-text-attachments.md)
- 定时任务：`src/scheduled-tasks/`；独立 SQLite、调度、provider 执行与普通终端恢复
- 跨运行时合同：`../packages/shared/`

详细系统语义从 `../docs/architecture/README.md` 进入，不要依据历史 plan 或 prototype 推断。

## 边界

- `src/routes/` 和 `src/ws/` 只做传输层装配、鉴权、输入校验和响应映射；领域状态与生命周期留在
  对应能力目录。
- `src/app-server`、`src/auth`、`src/terminal`、`src/voice` 不反向依赖
  `src/routes` 或 `src/ws`。
- 前后端或跨进程共享的 DTO、事件和协议修改必须落在 `packages/shared`，并同步检查所有真实消费者。
- 不把 Backend-only 存储模型或服务实现迁入 `packages/common`。
- 资源创建成功后立即登记清理责任；工厂交付前的失败由工厂回收。借用服务不取得关闭权。
  后台任务须停止调度并等待进行中的工作，之后才能关闭所依赖的存储；单项清理失败不跳过其余资源。
- 行为验证优先使用现有 `scripts/verify/`、测试计划和真实运行验收。

## 验证

```bash
pnpm --filter @runweave/backend typecheck
pnpm --filter @runweave/backend lint
pnpm architecture:check
pnpm backend:verify-lifecycle
pnpm scheduled-tasks:verify-runtime
```

生命周期端到端验收见
[`backend-runtime-lifecycle.testplan.yaml`](../docs/testing/platform/backend-runtime-lifecycle.testplan.yaml)；`ActivityStore` 启动、worker 重建退避与 10s/2s 关闭超时合同见 [activity-store-lifecycle.md](docs/activity-store-lifecycle.md)。
源码验证从安装态终端发起时，应清除继承的 `RUNWEAVE_ACTIVITY_WORKER_ENTRY` 和
`RUNWEAVE_EVOLUTION_WORKER_ENTRY`，避免误用已安装版本的 SQLite worker。

若实际使用 `dev:session` 系列命令，按根 `AGENTS.md` 使用 `$toolkit:runweave-dev-session`。
