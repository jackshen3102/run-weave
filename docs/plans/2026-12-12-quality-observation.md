# 每日大盘观察项复核

用户查看每日大盘时，能区分当前未闭环问题、匹配到复发的故障组、待复核组和可核销历史记录。

1. 在 backend/src/quality-workflow/observing-recurrence.ts 统一证据匹配，scripts/evolution-loop/quality-observing-audit.mts 同步使用。跨来源、版本或仅标题相似的证据留给复核，拒绝直接核销。
2. backend/src/daily-overview/service.ts 经 packages/shared/src/monitoring/daily-overview.ts 返回分组。frontend/src/pages/daily-overview-page.tsx 和 overview-sections.tsx 共用分组计数。缺证据和旧服务仍显示待复核提示。
3. 只读回放本机台账，核对分组与明细守恒。运行 pnpm verify:quality-store-resilience、大盘验证脚本和类型检查，确保冲突重试仍排除新增故障。按用户追加授权，通过 confirm_close 核销无复发或已验证恢复的到期记录，逐批复查并保留证据。
