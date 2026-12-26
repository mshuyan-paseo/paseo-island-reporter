# Changelog

## Unreleased

- **R165（跨主机执行会话 242-island-r165）接入全软件统一六档会话状态机共享模块，为 `v0.2.1` 做好准备**：隔离克隆基线 `origin/main == origin/dev == v0.2.0^{commit} == e27fc5ff4b5ec2de962b0e493f91fbc83657613d`，分支 `feat/r165-unified-session-state-machine`；版本保持 `0.2.0`，`package.json`/`package-lock.json`/`paseo-plugin.json`/`scripts/**`/`shared/private-text-redaction.ts`/`tests/fixtures/path-redaction-vectors.json` 零改动，不发版、不安装或重载插件、不重启 Paseo。
  - **共享内核**：`shared/session-state-machine.ts` 由 `scripts main 72be8c3f` 的已晋升模板逐字节 LF 拷贝（17,799 字节、`CR=0`、SHA-256 `32005c5b2619c83ff67d5f3b76ed184888943bcd0f3bb1f87bae632cdb3da7b7`），与 `remote-workspaces-sidebar` 共用同一套 `deriveUnifiedSessionState` 六档推导、`UNIFIED_SESSION_STATE_PRIORITY` 优先级、`isChildSessionSignals` 子会话判定、`aggregateUnifiedSessionState` 聚合与 `projectUnifiedStateForIsland` 投影。
  - **灵动岛接入**：`server/classify.ts` 删除手写官方桶到灵动岛映射与状态优先级分支，新增并导出 `deriveAgentUnifiedState`（别名 `deriveUnifiedStateForAgent`），再导出共享内核全部公共原语；`officialStateBucket`、`officialStateInput`、`waitingCount`、`readActiveUnstalledGoal`、`OFFICIAL_BUCKET_TO_ISLAND` 导出签名与既有契约保持稳定。`server/filter.ts` 的主/子会话判定委托 `isChildSessionSignals`（含 `parentAgent`/`parent.id` 指针），`resolveLocalParentId` 同步支持引用式父指针。`server/transitions.ts` 同机子会话聚合改为消费统一六档推导并用共享优先级聚合。
  - **统一语义**：主会话权限审批/待确认卡片/问答未读 → `needs_confirm` → 灵动岛 `waiting`（橙色告警）；未读错误 → `error`；运行中 → `running`；等待中 → `waiting` → 灵动岛 `running`；主会话完成未读 → `needs_review` → 灵动岛 `completed`；已完成 → `done` → 灵动岛 `null`。子会话/后台子任务永不进入 `needs_review`，正常执行完成直入 `done` 且不上岛；QA 面板信号对子会话完全惰性，仅真实官方权限 `needs_input` 可使子会话 `needs_confirm`。活跃未停滞目标模式（active unstalled goal）继续以既有 `running` 绿灯保持 `needs_review`/`done`，中间完成零告警、零闪断，暂停/停止/受阻/陈旧计划照旧释放；R129 陈旧完成抑制、R146 `alertRevision` 同态刷新、R143/R122 legacy 回退与 HA v13 文案/线协议不变。
  - **验证**：新增 `tests/r165-unified-session-state.test.mjs` 12 条对抗回归（模板字节/SHA-256/纯 LF、共享真值表、6×2 投影全矩阵、聚合、子会话信号与过滤器同源、六档主会话推导、主会话 QA→`needs_confirm`→`waiting`、主会话完成未读→`needs_review`→`completed`、子会话完成直入 `done`、目标模式绿灯保活、父指针聚合、导出兼容）；未改生产代码基线实跑 `tests 12 / pass 0 / fail 12 / skipped 0`（模板缺失且 `deriveAgentUnifiedState` 不存在；行为探针另证实旧版把完成子会话判为 `completed`、伪造 review 可使子会话 `waiting`、引用式父指针未被主会话过滤器排除），实现后定向 `12/12` 全绿、全量 `npm test` `411/411`（含既有 399 条，`fail 0`、`skipped 26` 为离线邻仓夹具条件跳过）。

## v0.2.0（2026-12-26）

- 基线正式版：R146 灵动岛联动统一「待查看」与 `alertRevision` 通知（`session-workbench-qa` v1 严格只读投影、R143/R122 legacy 仅新键 absent 回退、统一到期定时器与 0ms 告警令牌刷新、64 KiB UTF-8 字节守卫、跨 R145 r2 契约对拍），沿用 Paseo 官方状态桶与既有四英文状态线协议。后续开发记录写在顶部 `## Unreleased`，发版时由发布脚本晋升为对应版本标题。
