# ActivityStore 生命周期与恢复合同

本文档承载 `backend/src/activity/runtime.ts` 与 `ActivityStore` 的详细运行时边界（从 `backend/AGENTS.md` 下沉，保持常驻上下文精简）。

- Activity 启动仅等待 worker 完成数据库打开、schema 初始化和密钥校验，不执行全库完整性或外键扫描；`ActivityStore.integrity()` 保留为显式诊断能力，不在启动或后台维护中自动调用。
- 初始化失败与 worker 清理失败分别记录，清理错误不得覆盖原始初始化错误。
- Activity worker 意外退出（含退出码 0）、报错或请求超时后，拒绝本轮请求，保留同一 store 对象并等待旧 worker 确认退出后重建；重建失败按 1–30 秒指数退避，稳定运行 30 秒后重置退避。
- 恢复期间查询和写入明确拒绝，ready 成功后 runtime status 恢复可用；不自动重放结果不确定的请求。
- 首次初始化失败仍由工厂回收，不启动后台重建。关闭取消重建，旧代异步工作不能写入新 worker。
- 请求期限为 10 秒，包含排队、记录的仓库解析、worker 执行和响应处理，为现有 5 秒 SQLite 锁等待留出执行余量。
- `ActivityStore.close()` 的记录排空与退出共用 2 秒期限，强制终止另等最多 500 毫秒；仍未退出时明确报错，不把资源回收未完成报告为成功。
