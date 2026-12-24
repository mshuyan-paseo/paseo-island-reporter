# 灵动岛状态上报 — 原始需求档案

- 插件 ID：`paseo-island-reporter`
- 229-1 接入记录（2026-12-24，派单 229-1 第一批）：经 `scripts/sync-gates.mjs --apply --repos` 精确同步新母版 `shared/private-text-redaction.ts`（SHA-256 `70c3f6ab…`）与 560 条共享向量（原 487 条 + 73 条 d229-*，SHA-256 `dcb110af…`）：U1 固定闭集分隔符保 `, ; : < > ( ) [ ] "`、中文标点与空白，ASCII `. - *` 等非分隔符及右侧紧贴无标点中文随跨度整段遮（隐私 `mustNotContain` 零减、仅按 U2 反转 32 条资源/非法字面量旧反断言）；U2 仅放行结构安全 P2 包坐标；U3/U5 由 AG/AE 后续批次接入，本仓不声明 network；cap 由母版 `maxLength` 完成，marker 计入且不切占位符/P2/键值语法（预算边界可回退使行长略短）；`redactEmails:false` 忽略、邮箱默认遮、回调不调用。已知边界（新旧两版均漏，不属本次引入、本轮不扩改）：`alice%40example.com`、全角 `＠`、`alice(comment)@example.com`、`alice@10.0.0`。 本仓同步母版/向量与共享 `server/local-daemon-connection.ts`（旧副本对齐 c779 系列当前模板）；`tests/audit-144-rpt.test.mjs` 对显式 options 向量（如 U5 network）直测共享母版，RPT 自身不声明 network；`tests/fix-215b-email-master.test.mjs`、`tests/log-hygiene.test.mjs` 更新 U1/U2 期望与绑定标题。版本保持 0.1.21，不改版本号/不发版/不重载。
- 最后更新：`2026-12-24`（派单 224-C：经 `sync-gates --apply --repos` 仅同步本批五仓，本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 475 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `728c3557…`）对齐 224-M 正式母版，当前向量计数 475 条；邮箱脱敏默认遮蔽、仅保留三类整域名例外并支持 `emailPlaceholder` 回调，本仓仍用默认占位符 `[邮箱已隐藏]`；`tests/fix-215b-email-master.test.mjs` 追加两条 224-M 强回归并补 REQ-08 验收项 10 与两条绑定；SW 提交推送最新 dev `f6683b0` 后按既有 `tests/sw-goal-fixture.mjs --update` 刷新两份跨仓夹具来源标签 20 处；既有测试期望零变更，版本保持 0.1.21，`OVERVIEW.md` Unreleased 同步）。此前更新：`2026-12-24`（派单 220-B 阶段二：经 `sync-gates --apply` 同步 220-M 定稿母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 444 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）；五类 220-M 回归先在旧副本取得红基线，同步后定向转绿并补入 REQ-08 绑定；当前状态向量计数 444 条，215/217/218 历史条目数字保持原样；新增 Unreleased/变更记录，版本保持 0.1.21）。此前更新：`2026-12-24`（派单 220-B / 阶段一：219-Z1-05 文档历史更正——按 `HEAD^` 原文把 `OVERVIEW.md` 与 `REQUIREMENTS.md` 的派单 215-B 历史条目共享向量数由 353 恢复为当时真实的 292 条，218-B/217-M 历史条目保持 353 条（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）；仅文档改动，版本保持 0.1.21，证据见 `artifacts/self-check-204/fix-220b/`）。此前更新：`2026-12-24`（派单 187：R50 待确认卡片最高优先级 `waiting` 与到期自动退场，仅功能分支 `feat/r50-pending-choices-island`（基线 `origin/main` `0db7356` / `v0.1.20`），插件自身版本保持 `0.1.20`、SDK 保持 Paseo `0.22.4`；上一发版派单 179 记录保留于需求变更记录）
- 维护规范：遵循 `paseo-island/requirements-spec.md`；凡需求新增、修改、纠偏或退役，须在同一次改动提交中同步更新本文件及对应自动化测试绑定。

## 需求条目

### REQ-01：主会话状态快照上报 Home Assistant
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「工作方式」（去抖快照+60s 心跳，供 iPhone 灵动岛汇总）。
- 原始需求：用户希望 iPhone 灵动岛实时看到本机 Paseo 主会话的活跃数量与状态，变化约 1s 内送达 HA，另有心跳兜底。
- 验收场景与真实宿主契约：
  1. 真实目录订阅驱动变化，去抖后 POST `{haUrl}/api/states/sensor.paseo_island_<slug>`，state 为活跃数、attributes 含会话列表。
  2. fullList 分页对账不得覆盖更新的订阅更新（派单 134-A G2-RPT-02）：分页 await 期间经 applyUpdate 到达的变更（新建/状态更新/删除）记录于窗口 map，`agents.clear()` 填充 collected 后按序回放覆盖；代次守卫使更新的 fullList 取代旧在途代次，stop 清理窗口状态；最坏时序下旧页（如旧 running）不得回退窗口内更新。
- 验证级别：`auto`
- 自动化验证：
  - `tests/reporter.test.mjs` :: `debounced snapshot POST after change, correct slug and state count`
  - `tests/reporter.test.mjs` :: `G2-RPT-02: fullList pagination cannot overwrite updates arriving in its await window (worst-case timing)`

### REQ-02：只报主会话，排除子/背景/归档/closed
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「主会话判定」与 filter.ts（parentAgentId/双 parent label/background/archived/closed）。
- 原始需求：灵动岛只统计用户主会话，本机与跨主机子会话、背景、已归档、已关闭一律不计数。
- 验收场景与真实宿主契约：
  1. 跨主机子会话 upsert 绝不进入快照/计数。
  2. projectless 覆盖（派单 100-B G1-09）：本机自有 lean 连接经公开能力路径 opt-in `projectless_workspaces`（真实 hello 帧捕获断言），未来无项目工作区的主会话计入快照并正常告警；projectless 子会话（parent 信号）仍排除。全部读取（fullList + 目录订阅）走同一 opted-in 连接，无观察/读取不对称；代报实例经 hosts.client 的远端连接能力由宿主控制，仍为上游边界（OVERVIEW 如实注明）。宿主契约：未 opt-in 客户端收不到 projectless 条目且其 agent_update upsert 被降级为 remove（COMPAT v0.22.0）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/reporter.test.mjs` :: `cross-host child upsert is never reported`
  - `tests/g1-09-projectless.test.mjs` :: `G1-09: connectLocalDaemon hello advertises the projectless_workspaces opt-in`
  - `tests/reporter.test.mjs` :: `G1-09: projectless main session is counted and alerts normally`
  - `tests/reporter.test.mjs` :: `G1-09: projectless sub-session (parent label) is still excluded from counting`

### REQ-03：告警令牌单请求原子送达与回滚防误震
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「上报」（alert_token 随快照原子送达、单飞防乱序、回滚防迟到误震）。
- 原始需求：会话进入待确认/出错/已完成时灵动岛只震一次；失败重试期间若会话已被查看/恢复，不得迟到误震；后发快照不得覆盖先发。
- 验收场景与真实宿主契约：
  1. 告警立即取消去抖、单快照携带 alert_token；在途新告警只标 dirty 待补发；回退到已确认令牌。
  2. 目标模式中间态零延迟静默（派单 73-B）：`metadata["session-workbench-goal"]` 活跃（active=true、archivedAt=null）且未 stalled 时，任何中间回合结束（idle+finished）或等待续跑（loop running/waiting/resuming）一律分类 running，0 完成通知、0 额外 POST；静默草稿目标（无 loop、无 attention）返回 null 不占灵动岛；畸形/缺失 metadata 不抛错、按普通会话降级。宿主契约：Paseo 0.22.2 `agent_update` 与 `fullList` 的 agent 均携带完整 metadata。
  3. 零人为延迟（派单 73-B 批注 2 取消 3s 确认窗）：目标真正完成（active=false/已归档）、彻底 stalled 停摆、待审批、出错均 0 延迟通知；非目标会话 running→completed 保持既有 0 延迟立即告警；`server/transitions.ts`、`server/reporter.ts` 与既有单测相对 b202d99 零改动。
  4. **首拉盲窗令牌零等待（RPT-R1，派单 140-B）**：启动首次 fullList 失败期间，订阅 update 经 recompute 消费的告警 transition 已置未确认令牌，但其立即 flush 被 `firstListSucceeded` 门控静默；首次 fullList 成功后若无新 transition，旧实现令牌要等 60s 心跳。现 fullList 成功后若仍有未确认令牌（`activeAlertToken !== confirmedAlertToken`）且无在途 POST 即立即 flush 一次。不重复震动（单飞守卫：在途 POST 要么已携带该令牌、要么更新令牌已经 flushImmediately 标 dirty 待补发，跳过不会丢失也不会重复）；不补发已消失告警（recompute 内 prunePendingAlerts 已把已查看/已恢复会话的令牌回退为已确认值）；拉取成功时上报仍未启用（enabled=false 等）则零 POST，启用后首个快照携带该令牌。
  5. **盲窗补发只在首次由失败转为成功触发一次（RPT02，派单 143-A / audit-142-z1 §3.4 建议修复，RPT-R1 引入）**：`firstListSucceeded` 由 `false→true` 的首次成功才允许走盲窗补发；后续稳态 fullList 成功（订阅不健康时的 45s fallback tick、健康订阅的 snapshot 重同步）即使仍有未确认告警令牌也不得 `flushImmediately` 或重置 `snapshotRetryAttempt`。告警失败后 3s→8s→15s 快速重试预算恰好消耗一轮，耗尽后无快闪 timer，只等 60s 心跳兜底；多轮 45s tick 不产生新一轮突发、不抢占当前预算、不清掉待重试定时器。首次失败的盲窗事务仍零等待补发一次且不重复/不回振/不丢在途令牌（原有 RPT-R1 六条绑定全保留）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/audit-143a-rpt02.test.mjs` :: `RPT02: 订阅不健康 + 告警未确认 + HA 持续失败时，多轮 45s fullList 成功不补发、不重置 3s/8s/15s 预算`
  - `tests/audit-143a-rpt02.test.mjs` :: `RPT02: 告警重试在途期间稳态 fullList 再成功不抢占预算、立即补发或清掉待重试定时器`
  - `tests/audit-143a-rpt02.test.mjs` :: `RPT02: 首次全量列表失败→首次成功仍立即补发一次（保留 RPT-R1 正向契约）`
  - `tests/reporter.test.mjs` :: `single-flight: a new alert during an in-flight POST does not issue a concurrent POST and is re-sent after it settles, preserving the new unconfirmed token`
  - `tests/reporter.test.mjs` :: `failed alert then session viewed during backoff rolls alert_token back to the confirmed empty token (no late vibration)`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R1: alert consumed during the first-list blind window is delivered immediately after the first successful fullList (no 60s wait)`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R1: blind-window delivery posts exactly ONE snapshot; heartbeat re-sends the confirmed token (no double vibration)`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R1: alert viewed during the blind window is never back-sent after the first successful fullList`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R1: alert recovered to running during the blind window is never back-sent after the first successful fullList`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R1: fullList success while a snapshot POST is in flight neither loses nor duplicates the unconfirmed token`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R1: first fullList success while reporting is still disabled posts nothing; enabling later delivers the pending token`
  - `tests/fix73b.test.mjs` :: `73B goal intermediate rounds classify running for every loop state (undefined/running/waiting/resuming)`
  - `tests/fix73b.test.mjs` :: `73B malformed/missing goal metadata never throws and degrades to normal-session classification`
  - `tests/fix73b.test.mjs` :: `73B reporter: goal completion race emits exactly one completed alert_token immediately (0 delay)`
  - `tests/fix73b.test.mjs` :: `73B reporter: silent draft goal never occupies the island`
  - `tests/fix73b.test.mjs` :: `R64 reporter: 目标模式中官方 needs_input/failed 仍立即告警（0ms）`
  - `tests/fix73b.test.mjs` :: `73B reporter: stalled goal releases a completed alert immediately (0 delay)`
  - `tests/fix73b.test.mjs` :: `73B reporter: non-goal running->completed keeps immediate 0-delay alert`

### REQ-04：设置门控（enabled/haUrl/haToken）
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW「设置」。
- 原始需求：用户未配置/关闭时不向 HA 写任何状态，避免覆盖其他写入方。
- 验收场景与真实宿主契约：
  1. enabled=false 或缺 haUrl/haToken 时零 POST。
  2. settings.read() RPC 传输失败时 readConfig 安全降级（保留上一份有效配置+脱敏限长节流日志），start 与设置变更回调零 unhandledRejection，读取恢复后正常门控（派单 65-B / R2-G2-03，对齐 dsh SettingsGate read_error）。
- 验证级别：`auto`
- 自动化验证：
  - `tests/reporter.test.mjs` :: `disabled gate suppresses POSTs`
  - `tests/fix65b.test.mjs` :: `R2-G2-03 readConfig failure degrades safely: start resolves, throttled log, no unhandledRejection`

### REQ-05：断线回退轮询、退避重订阅、不假 0
- 状态：`active`
- 来源：历史提交与文档还原（待用户核对）；OVERVIEW（45s 回退、5s→30s 重订阅退避、断线保留最近已知数）。
- 原始需求：订阅/路由断开时灵动岛不显示假 0，保留最近已知会话数，恢复后自动重建订阅。
- 验收场景与真实宿主契约：
  1. 运行期路由丢失心跳重发最近已知数；回退 tick 重建订阅带退避。
  2. 启动期不假 0（派单 100-B G1-10 / 120-A G1-RPT-01）：连接成功但首次 `fullList()` 未成功完成并写入 `agents` 时，`firstListSucceeded=false`，60s 心跳与设置回调一律跳过 POST（HA 保留上一运行期值，优于假 0）；`snapshot` 回调不提前置位，仅真实 `fullList()` 成功后（含已知为空）才恢复正常上报；start/stop 重置标志。
  3. 重连重读 `paseo.pid` 与句柄释放（120-A G1-RPT-04）：`createLocalDaemonTransportFactory` 在每次连接/自动重连时重读 `paseo.pid`（支持 Windows 随机命名管道轮换）并在 `close` 时 `terminate()` 释放管道句柄。
  4. **停止信号贯穿连接建立全程（RPT01，派单 143-A / audit-142-z1 §3.4 必修，既有）**：真实 `@getpaseo/client` 0.22.2 在 `reconnect.enabled` 下首次 `connect()` 遇到传输错误/握手超时只调度内建退避重连、不 reject；`stop()` 时 reporter 尚未持有 daemon 句柄。本机 `connectLocalDaemon(signal)` 在创建 lean client 后、`await connect()` 之前就注册 abort→`client.close()`，已 abort 的 signal 立即 close 并抛 AbortError；连接交付（`connect()` 成功且未 abort）后立即移除监听，不再让同一 stop 信号在停止阶段抢跑关闭 origin（A-01/REQ-15 显式有序 teardown）；`client.close()` 拒绝 pending connect 并清除 reconnectTimeout/连接尝试定时器，随后零拨号、零残留 timer。relay 代报 `connectRoutedDaemon(serverId, signal)` 同样在 origin 连接/路由建立阶段接入停止信号：`hosts.client()` 等待路由打开期间 abort 立即以 AbortError 拒绝、有序关闭 origin/local、迟到的 routed API 被 dispose；routed API 交付即同步解绑停止信号，后续显式有序关闭 routed API → origin API → origin lean client（A-01/REQ-15）。`createReporter.attemptConnect` 在 stop 取消时安静收尾（不记 Daemon connect failed、不排自有 connectRetryTimer）；非 stop 失败仍按 2s/5s/10s/30s 重试。
- 验证级别：`auto`
- 自动化验证：
  - `tests/audit-143a-rpt01.test.mjs` :: `RPT01: 真实 0.22.2 SDK 本机目标不可达时 abort —— connect 有界拒绝、定时器清空、随后零拨号、监听移除`
  - `tests/audit-143a-rpt01.test.mjs` :: `RPT01: 已 abort 的 signal 创建 client 后立即 close 并拒绝，零拨号、零监听、零定时器`
  - `tests/audit-143a-rpt01.test.mjs` :: `RPT01: relay 代报真实 origin 握手后 hosts.client 目标路由无响应时 abort —— connectRoutedDaemon 有界拒绝、零残留定时器/拨号`
  - `tests/audit-143a-rpt01.test.mjs` :: `RPT01: reporter 在真实 SDK connect pending 时 stop —— start 收尾、无自有 connectRetryTimer、无失败日志噪声、之后零拨号`
  - `tests/reporter.test.mjs` :: `mid-run route loss keeps the last known session count (never a false 0) until recovery`
  - `tests/reporter.test.mjs` :: `fullList RPC error is caught, logged, and never posts a false 0 before the first list succeeds`
  - `tests/reporter.test.mjs` :: `G1-10: startup fullList failure gates heartbeat AND settings-callback snapshots; recovery reports normally`
  - `tests/reporter.test.mjs` :: `G1-10: a successful first list with zero sessions still heartbeats a true 0 (no over-gating)`
  - `tests/reporter.test.mjs` :: `G1-RPT-01: startup fullList fails -> snapshot arrives -> second fullList fails -> heartbeat and settings callback emit 0 POST`
  - `tests/reporter.test.mjs` :: `G1-RPT-01: startup fullList fails -> snapshot arrives -> second fullList pending -> heartbeat/settings emit 0 POST until fullList settles`
  - `tests/daemon-transport.test.mjs` :: `G1-RPT-04: auto-reconnect re-reads paseo.pid and connects to the NEW rotated owner pipe`
  - `tests/daemon-transport.test.mjs` :: `G1-RPT-04: IPC dial attaches close->terminate handler to release pipe handles`

### REQ-06：relayHosts 代报与单一写入方
- 状态：`active`
- 来源：用户原始指令（派单 31A / R11，2026-12-19）；OVERVIEW「代报」与 relay-manager.ts。
- 原始需求：网络受限主机（如 cage）不装/不启用上报，由公司-pc 经本机 daemon 路由代报其传感器；同一传感器单一写入方，本机 serverId 不被代报。
- 验收场景与真实宿主契约：
  1. 代报实例写目标 slug、hostLabel 用配置名、reporter 属性为写入方；本机 serverId 跳过；停止/移除不写 HA。
  2. stop() 立即中止在途快照 POST（派单 134-A G2-RPT-03）：实例级 stopController，每次 postJson 的 AbortSignal 经 `AbortSignal.any` 关联 stop 信号与 15s 超时；stop 时信号立即 aborted，0 迟到写入、0 失败日志、0 重试排队、不更新失败计数。
- 验证级别：`auto`
- 自动化验证：
  - `tests/relay.test.mjs` :: `manager never relays the local host and stops everything on stop()`
  - `tests/reporter.test.mjs` :: `relay instance uses target serverId slug and configured hostLabel; reporter attribute is the writer`
  - `tests/reporter.test.mjs` :: `G2-RPT-03: stop() aborts an in-flight snapshot POST immediately — zero late writes, zero error logs, zero retries`

### REQ-07：订阅重建单飞防泄漏
- 状态：`active`
- 来源：用户原始指令（派单 51-B / G2-2，2026-12-20）；r1-audit-G2.md。
- 原始需求：重建订阅 RPC 挂起时不得并发创建第二个泄漏订阅；停止时全部已建订阅释放。
- 验收场景与真实宿主契约：
  1. 在途单飞守卫，tick 仅置待重跑；stop 释放全部、无活跃回调残留。
- 验证级别：`auto`
- 自动化验证：
  - `tests/g2-behavior.test.mjs` :: `G2-2 subscribeDirectory single-flight: no concurrent rebuild, stop releases every subscription`

### REQ-08：失败日志脱敏限长节流与无订阅分支可见
- 状态：`active`
- 来源：用户原始指令（派单 51-B / G2-7、G2-8，2026-12-20）。
- 原始需求：HA POST/fullList/connect 持续失败不刷屏、不泄凭据；无订阅契约违反分支不再静默。
- 验收场景与真实宿主契约：
  1. 先脱敏再限长 200；首条+每第10节流、成功重置+恢复日志；无订阅分支有日志+退避。
  2. relay-manager 的 reconcile/start 失败日志与 index.server 的 start catch 同样收敛到共享 log-hygiene 脱敏限长函数（reconcile 连续失败节流、成功清零），不得裸打 err.message（派单 65-B / R2-G2-04）。
  3. 运行期订阅 error 回调日志同构节流（派单 134-A G2-RPT-01，含精准返工；派单 137-D S3 因果措辞纠偏）：**25 轮合成最坏时序**（error→越过 resubDelay 由回退 tick 成功重建但尚未收到数据）仅输出第 1/10/20 共 3 条 error 日志且 0 条误报 recovered；仅在收到健康 snapshot 或有效 upsert/remove update 数据时重置计数并在此前连续失败时输出恰好 1 条恢复日志（仅建立成功不重置），再次失败从第 1 条重新输出。**替身忠实度边界（S3）**：真实 SDK `@getpaseo/client/dist/connection/owned.js:159-181` 正常路径在 `subscribe()` 内**同步回放**缓冲 snapshot（`deliver(observer)` 后接 buffered updates），且 `ready` 仅在 accept 置 snapshot 后 resolve，故「重建成功但无数据」在正常路径**不可达**；真实边界是 `overflow` 分支（:163-172）——它不同步回放，而是 release 后重新 start 注册，该分支下才可能出现无数据重建。本仓测试替身的 `subscribe(o)` 只记录 observer、从不回放 snapshot，构造的是**合成最坏时序**，不是正常宿主行为的复现。**因果归因（S3）**：真正根治刷屏的是「失败节流（首条+每第10）+ 数据门控重置构成的抖动防护」；134-A 的重置判据返工安全，但在真实宿主正常路径上行为中性，不是刷屏的根治因（原文「避免真实抖动下每轮误报 recovered 造成 2× 刷屏」属过 claim，已纠偏）。
  4. **`cappedDetail` 严格限长含截断标记（O2，派单 137-D）**：截断标记计入 `cap` 上限，结果严格 `<= cap`（默认 200），与共享 `server/local-daemon-connection.ts` `redactAndCapLog` 的 G1-14 capText parity 一致；原 slice-then-append 形式产出 `cap+1` 字符。先脱敏后限长的顺序不变，跨界秘密不得残留任何片段；`cap <= 0` 返回空串；`detail.length <= cap` 时原文不截断。
  5. **relay 周期日志按故障期去重（RPT-R2，派单 140-B）**：`relay-manager.ts` 的 "Relay reconcile skipped: settings not ready" 每次进入故障期只记一条（O1 45s tick 在身份缺失期间持续 reconcile，持续 invalid 不得按 tick 刷屏），settings 恢复 ready 即重置故障期，再次故障可再记一条；"Relay skip: … is the local host" 同一配置条目每跳过 episode 只记一条，条目移除后重新加入视为新 episode 可再记。实例增删/重启等真实生命周期事件日志不受影响。
  6. **SDK logger 注入与按稳定消息键节流（RPT03 返工，派单 144-A / 146-A；C-03 派单 207-A 收敛）**：`server/daemon.ts connectLocalDaemon` 为自有真实 lean client 注入模板共享 `createSanitizedSdkLogger({ maxLength: 200, minLevel: "info", sink: console.warn 单行 })`，所有接受级别经共享 `redactAndCapLog`（`redactEmails: true`）输出单行脱敏、限长≤200、节流文本（无路径/凭据/普通邮箱、保留原因、绝不裸打 Error/stack），debug 被 minLevel 过滤。模板按「级别 + 稳定消息键」计数（首次 + 每第 10 次，60s 心跳，键表 LRU≤64，`stats()` 只读诊断）。本仓 `server/log-hygiene.ts` 的 `createSdkLogger`（及 `formatSdkLog`/`stableSdkMessageKey`）保留为 reporter 本地更严格的历史兼容/测试漏斗（`mode:"all"` 隐藏一切绝对路径，≤200，debug no-op，首条+每第10次，LRU≤64），但生产路径已不再使用它，SDK logger 只有模板一套生产实现；两者共用同一 `shared/private-text-redaction` 且均开启邮箱脱敏，无冲突的第二生产实现。其稳定键细节：有非空 `msg` 取归一后的 msg（空白折叠；绝对路径/凭据/邮箱先经共享脱敏，UUID/时间折叠，不使用错误 message/stack/完整格式化行）；无 msg 时取错误名 + 错误码（支持 `Error` 与 SDK `{err|error|cause}` 包装，缺省 `Error:no-code`），绝不含错误正文里的路径、时间、编号等易变内容。键表默认上限 `SDK_LOGGER_MAX_KEYS=64`（`maxKeys` 可注入 ≥1），Map 插入序实现 LRU：每次命中（含被节流吞掉的调用）续命，新键超限淘汰最久未用项，被淘汰键再次出现从首次重新计数，表大小绝不无限增长。同消息 100 次恰在 1/10/20/…/100 输出 11 条；A 连续 3 次后 B 首次必输出，不同级别同消息各计。`relay.ts hosts.client()` 子连接无公开 logger 注入点仍属上游边界，未改 SDK。
  7. **普通邮箱脱敏与生产日志出口核查（C-03，派单 207-A；派单 215-B 归并共享母版）**：`server/log-hygiene.ts` 的 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog`/`createSdkLogger` 与共享模板 `server/local-daemon-connection.ts createSanitizedSdkLogger`（含默认 sink）对普通邮箱 `alice@example.com` 及句末标点形态 `alice@example.com.`、`bob@example.com.` 一律整体遮蔽为 `[邮箱已隐藏]`，句末 `.`/`-` 保留在占位符之外；输出中不得残留完整地址、本地部分 `alice`/`bob` 或域名 `example.com`，且仍保持 ≤200/单行/无原始栈。派单 215-B 起本仓不再保留 207-A 的本地 `redactResidualEmails` 兜底：`shared/private-text-redaction.ts` 由 `sync-gates --apply` 同步为 213-M 根治版（在 TLD 判定前裁出尾随 `.`/`-`、先邮箱后长秘密串、限长前完成脱敏），`redactSensitive`/`errorDetail`/`cappedDetail`（单次共享调用先脱敏后严格限长）/`formatSdkLog`/`stableSdkMessageKey`/`createSdkLogger` 全部只经该共享权威（同时保留 `https://user:pw@host` 的 URL userinfo 语义，并保留 `icon@2x.webp`/`left-pad@1.3.0-rc` 等非邮箱文本）；`server/daemon.ts` 自有 lean client 仅保留共享模板 logger 的 `maxLength:200`/`minLevel:"info"`/`console.warn` 单行 sink，不再在 sink 后置补救。`server/relay-manager.ts` 的实例启动/诊断日志对配置显示名经 `redactSensitive` 脱敏（`srv_MAIL=alice@example.com` 只显示占位符，安全 serverId 保留）；入口 `index.server.ts` 日志包装对每条 reporter/relay-manager 输出再过 `redactSensitive`；`server/reporter.ts` 所有错误细节走 `cappedDetail`，固定诊断文案不含用户私密文本。`tests/fix-215b-email-master.test.mjs` 以生产等价共享 SDK logger 配置扫描 0–220 字前缀共 221 例，断言 200 字上限下零明文/片段泄漏，并覆盖本地漏斗句末地址、紧/远景截断边界与资源名/版本保留；`relay.ts hosts.client()` 的 SDK 子连接无公开 logger 注入点仍属上游边界。
  8. **217-M 续同步与五类边界强回归（派单 218-B）**：`sync-gates --apply --repos paseo-island-reporter` 将 `shared/private-text-redaction.ts`（SHA-256 `dbf9a776…`）与 353 条 `tests/fixtures/path-redaction-vectors.json` 同步为 217-M 根治版。生产等价共享 SDK logger（`createSanitizedSdkLogger({maxLength:200,minLevel:"info",sink:console.warn})`，每例恰一条 `[sdk:warn] notify …`、≤200 字）与 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog` 精确输出：`SMTP rejected alice@example.com-please` → `SMTP rejected [邮箱已隐藏]-please`；`alice@example.中国`、`alice&bob@example.com`、`"alice ops"@example.com` → `[邮箱已隐藏]`；`联系 alice@例子.公司失败` → `联系 [邮箱已隐藏]失败`，尾词「失败」保留绝不被吞；`icon@2x.webp`、`left-pad@1.3.0-rc` 及句内形态在全部本地漏斗与生产 SDK logger 输出中零误遮。`tests/fix-215b-email-master.test.mjs` 两条 218-B 强回归绑定如下。
  9. **220-M 定稿母版同步与五类边界强回归（派单 220-B 阶段二）**：`sync-gates --apply` 将 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 444 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）同步为 220-M 定稿版；当前向量计数 444 条，215/217/218 历史条目数字保持原样。生产等价共享 SDK logger（`createSanitizedSdkLogger({maxLength:200,minLevel:"info",sink:console.warn})`，每例恰一条 `[sdk:warn] notify …`）与 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog` 精确输出并幂等：引号内含 @ 的 `"alice@example.com"@example.org` 整封遮为 `[邮箱已隐藏]`；域字面量 `user@[192.168.1.1]` 整封遮蔽；新增已委派中文 TLD `alice@example.网站优化` → `[邮箱已隐藏]优化` 保留尾词「优化」；真实 `.mov` 后缀 `alice@example.mov` 遮蔽；资源名 `clip@2x.mov` 原样保留不误遮。`tests/fix-215b-email-master.test.mjs` 两条 220-M 强回归在旧副本红基线 5/7、同步后定向 7/7 绿，绑定如下。
  10. **224-M 正式母版续同步、默认遮蔽收紧回归与跨仓夹具来源刷新（派单 224-C）**：`sync-gates --apply --repos`（仅本批五仓）将 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 475 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `728c3557…`）同步为 224-M 正式母版；**当前向量计数 475 条**（原 444 条追加 31 条 `d224-*`，历史条目数字保持原样）。契约改为默认遮蔽、仅放行三类整域名例外（资源扩展名、数字密度资源名、完整版本号）；混写变音符/组合符 IDN、版本前缀真实 TLD、预发布词表外真实 TLD（`dev`/`next`/`zip` 等）与 `com1`/`co1m`/`com2024年` 数字尾标签整封遮为 `[邮箱已隐藏]` 并保留句末标点、词缀与正文词；完整版本 `pkg@2.0.0-beta.1`/`pkg@1.3.0-rc`、资源扩展名 `report@example.docx`/`icon@example.woff2`、数字密度资源 `clip@2x.mov`/`data@2x.map`、常见非地址令牌 `pkg@1.2.3`/`actions/checkout@v4.1.1` 及非邮箱形态 `alice@example.c`/`alice@example.com1.2` 原样保留，无新增业务日志误伤。`tests/fix-215b-email-master.test.mjs` 两条 224-M 强回归经 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog` 与真实生产等价 SDK logger 精确断言并幂等，只在同步后的母版上验证（未另测旧副本红基线）；既有测试期望零变更，无需适配旧断言。本次在 session-workbench 提交推送最新 dev（`f6683b0`）后按既有规范执行 `node tests/sw-goal-fixture.mjs --update` 刷新跨仓夹具：`tests/fixtures/session-workbench-goal-docs.json`（19 处：producer、contract.source、16 个真实引擎场景 provenance、1 个旧版兼容向量 provenance）与 `shared/session-workbench-goal-contract.generated.ts`（1 处 source）共 20 处来源标签由上一记录 `af9993f` 更新为 `f6683b0`，其余字节零变化（16 场景、1 兼容向量、停止原因/决策映射与判定值不变）；随后 `node tests/sw-goal-fixture.mjs` 无更新模式对照一致。绑定如下。
- 验证级别：`auto`
- 自动化验证：
  - `tests/g2-behavior.test.mjs` :: `G2-8 HA POST failure logs throttled and recovery logged`
  - `tests/g2-behavior.test.mjs` :: `G2-7 no-subscription branch logs and backs off`
  - `tests/fix65b.test.mjs` :: `R2-G2-04 relay reconcile/start failure logs are redacted and capped (C2)`
  - `tests/g2-behavior.test.mjs` :: `G1-RPT-02: fullList recovery resets listFailStreak and logs recovery, next failure logs immediately as x1`
  - `tests/reporter.test.mjs` :: `G2-RPT-01: 25 synthetic worst-case flapping cycles (error -> rebuild without data) log only #1/#10/#20 with zero false recovery; healthy snapshot then logs one recovery`
  - `tests/reporter.test.mjs` :: `G2-RPT-01: snapshot success resets the runtime error streak with one recovery log`
  - `tests/reporter.test.mjs` :: `G2-RPT-01: valid upsert/remove update events reset the error streak with one recovery log`
  - `tests/log-hygiene.test.mjs` :: `O2: cappedDetail counts the truncation marker within the cap (G1-14 parity)`
  - `tests/log-hygiene.test.mjs` :: `O2: cappedDetail honours every custom cap strictly (boundary family)`
  - `tests/log-hygiene.test.mjs` :: `O2: cappedDetail leaves a detail at or below the cap untouched`
  - `tests/log-hygiene.test.mjs` :: `O2: redaction still runs before capping, so no partial secret survives the boundary`
  - `tests/log-hygiene.test.mjs` :: `O2: cappedDetail and the shared redactAndCapLog agree on the strict cap contract`
  - `tests/log-hygiene.test.mjs` :: `O2 anchor: redactSensitive still redacts bearer/pairs/userinfo/query and shouldLogFailure throttles`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R2: settings-not-ready logs once per failure episode across 45s ticks; recovery then re-failure logs again`
  - `tests/fix140b-rpt.test.mjs` :: `RPT-R2: Relay skip local-host notice logs once per episode across repeated reconciles; remove then re-add logs again`
  - `tests/audit-146-sdk-logger-keys.test.mjs` :: `146-A/KEY1: 同级别 A 连报 3 次后 B 首次出现必须输出；不同消息键互不吞计数`
  - `tests/audit-146-sdk-logger-keys.test.mjs` :: `146-A/KEY2: 同一消息 100 次只输出首次与每第 10 次；错误详情/path/编号变化不影响同一消息键`
  - `tests/audit-146-sdk-logger-keys.test.mjs` :: `146-A/KEY3: 1000 个不同键时键表不超过上限（默认 64），每个新键首次仍输出；LRU 淘汰最久未用`
  - `tests/audit-146-sdk-logger-keys.test.mjs` :: `146-A/KEY4: 上限淘汰按最久未用（触碰续命，淘汰后重新计数），可注入较小上限验证`
  - `tests/audit-146-sdk-logger-keys.test.mjs` :: `146-A/KEY5: 无 msg 时按错误名/错误码作稳定键，绝不把错误 message/path/时间/编号纳入键`
  - `tests/log-hygiene.test.mjs` :: `C-03/EMAIL1: log-hygiene exports and createSdkLogger mask ordinary alice@example.com at every exit`
  - `tests/log-hygiene.test.mjs` :: `C-03/EMAIL2: shared createSanitizedSdkLogger masks ordinary alice@example.com in Error, object and msg without raw stacks`
  - `tests/relay.test.mjs` :: `C-03/EMAIL3: relay-manager starting/diagnostic logs mask ordinary alice@example.com labels`
  - `tests/log-hygiene.test.mjs` :: `C-03/EMAIL4: sentence-final alice@example.com. and plain bob@example.com are masked by the shared 213-M master at every reporter exit`
  - `tests/fix-215b-email-master.test.mjs` :: `215-B reporter: production SDK logger masks SMTP rejected alice@example.com. across the 0–220 prefix scan at the 200-char cap`
  - `tests/fix-215b-email-master.test.mjs` :: `215-B reporter: local log-hygiene funnels mask sentence-final addresses at tight/far caps with no local fallback`
  - `tests/fix-215b-email-master.test.mjs` :: `215-B reporter (229-1 U2): asset multipliers are masked while exact P2 left-pad@1.3.0-rc stays readable`
  - `tests/fix-215b-email-master.test.mjs` :: `218-B reporter: production SDK logger and local funnels mask hyphen-suffix, IDN, ampersand and quoted-local emails exactly`
  - `tests/fix-215b-email-master.test.mjs` :: `218-B reporter (229-1 U2): shared redaction, SDK funnels and logger mask asset multipliers; exact P2 stays readable`
  - `tests/fix-215b-email-master.test.mjs` :: `220-M reporter: production SDK logger and local funnels mask quoted-at, domain-literal, new CJK TLD suffix and real .mov TLD exactly and idempotently`
  - `tests/fix-215b-email-master.test.mjs` :: `220-M reporter (229-1 U2): clip@2x.mov resource multiplier is masked and idempotent through shared redaction, SDK funnels and production logger`
  - `tests/fix-215b-email-master.test.mjs` :: `224-M reporter: production SDK logger and local funnels mask mixed IDN, version-prefixed real TLD and digit-suffix labels exactly and idempotently`
  - `tests/fix-215b-email-master.test.mjs` :: `224-M reporter (229-1 U2): asset/non-P2 forms are masked; exact P2 versions and coordinates stay verbatim`

### REQ-09：server-id 迟现自动重读
- 状态：`active`
- 来源：用户原始指令（派单 51-B / G2-9，2026-12-20）。
- 原始需求：启动时 server-id 缺失而后出现时，上报应自动恢复而非永久聋；**本机上报与代报（relayHosts）同等适用**（派单 137-D O1 补齐代报侧对称性）。
- 验收场景与真实宿主契约：
  1. attemptConnect/回退 tick 在 serverId 空时重读，识别后开始正常上报。
  2. **代报侧周期重读（O1，派单 137-D）**：`relay-manager` 原本只在 reconcile 且 `localServerId` 为空时读一次，而 reconcile 仅由 `start()` 与设置变更触发；server-id 迟现且无任何设置变更时代报永久聋。现与本机 G2-9 回退 tick 对称：身份缺失期间按 `FALLBACK_TICK_MS`（45s）周期重读，拿到身份即自动 reconcile 启动代报实例并清除定时器；`stop()` 必须清除该定时器（零泄漏、停止后零重读零写入）。身份缺失期间「Relay idle」提示每轮空闲只记一次（不按 tick 刷屏）；迟现身份仍遵守单写者规则跳过本机条目；启动即在位时不启用多余定时器。
- 验证级别：`auto`
- 自动化验证：
  - `tests/g2-behavior.test.mjs` :: `G2-9 late server-id is re-read and reporting starts`
  - `tests/relay.test.mjs` :: `O1: a late local server-id is re-read periodically and un-deafens relay reporting`
  - `tests/relay.test.mjs` :: `O1: the late identity still never relays the local host (single writer per sensor)`
  - `tests/relay.test.mjs` :: `O1: a persistently absent server-id keeps re-reading without instances or log spam`
  - `tests/relay.test.mjs` :: `O1: stop() clears the periodic re-read and never reconciles afterwards`
  - `tests/relay.test.mjs` :: `O1: an identity present at boot arms no extra re-read timer`

### REQ-10：主会话活跃子会话状态聚合与陈旧完成态抑制
- 状态：`active`
- 来源：用户原始指令（派单 123-R42，2026-12-21；家-pc 主会话 `ca26e54e` 与 `dsh-orchestrator` 子会话 `d4e3c8e3` 实测复现）。
- 原始需求：当主会话存在运行中或待确认的同机子会话（含多层后代，即使未建立原生订阅、主会话自身 `waitingOn=0`）时，灵动岛应持续将该主会话显示为运行中或待确认，不得误报已完成，用户查看清除主会话未读注意力后也不得归零漏计；同时在子会话刚结束到唤醒主会话的短暂间隙抑制旧派单完成态、防止假完成误震，真实完成仍保持 0ms 立即通知。
- 验收场景与真实宿主契约：
  1. `resolveLocalParentId` 优先取 `parentAgentId` 并回退 `labels["paseo.parent-agent-id"]`（均 trim），当 `hostServerId` 与 `labels["paseo.parent-server-id"]` 均非空且不等时返回 `null`，隔离跨主机子会话。
  2. （R64 起基础桶改由官方函数得出，以下为灵动岛后置聚合层）主会话自身官方桶为 `done`（例如 `idle + waitingOn=0` 且已读）但存在同机活动子会话时归类 `running`、0 完成告警；查看主会话清除 `requiresAttention` 后只要官方子桶仍为 running/waiting（或处于 initializing 的旧聚合活动），仍保持 `running` 并计入快照。父自身官方 waiting/running 直接映射运行中。
  3. 子会话官方桶为 `needs_input` 时，主会话立即归类 `waiting` 并上报待确认告警，审批恢复后回到 `running`；主会话自身官方 `needs_input`/`failed`（待审批或未读 error）优先于子会话聚合；已读 error 属官方 `done`，不再凭 `status="error"` 自行报错。
  4. 多层后代链向上聚合至根主会话且带 `visited` 环保护（互环/自环/断链不死循环）；排除 `closed`（含家-pc 旧子会话 `58c09d82`）、`archivedAt`、`background: true`、`status: "error"`、普通 `idle` 与跨主机子会话，绝不误拉起主会话或抑制真实完成。
  5. `suppressedFinishedAt` 记录子会话活跃期间的主会话 `idle + finished` 签名（含插件重启首轮 `booted=false`），在子会话刚结束到主会话唤醒的间隙抑制旧签名假完成误震；主会话唤醒后产生新 `attentionTimestamp`（或跳过 `running` 帧直接出现新签名）以及主会话消失重现均 0ms 立即释放真实完成告警。
  6. `server/reporter.ts` 调用 `tracker.reconcile(..., serverId || undefined)`，端到端验证跨主机隔离、查看后保持计数、子会话待审批原子告警及间隙零假完成。
- 验证级别：`auto`
- 自动化验证：
  - `tests/r42-child-rollup.test.mjs` :: `R42-00: resolveLocalParentId resolves local parent and isolates cross-host parent-server-id`
  - `tests/r42-child-rollup.test.mjs` :: `R42-01: main idle+waitingOn=0+finished with local running dsh-orchestrator worker classifies running and emits 0 completion alerts`
  - `tests/r42-child-rollup.test.mjs` :: `R42-02: viewing main clears requiresAttention while local child still runs keeps main running and counted`
  - `tests/r42-child-rollup.test.mjs` :: `R42-03: stale finished suppressed when child ends before wake, real completion alerts immediately (0ms)`
  - `tests/r42-child-rollup.test.mjs` :: `R42-04: child pending permission escalates main to waiting alert and recovers to running after approval`
  - `tests/r42-child-rollup.test.mjs` :: `R42-05: multi-level descendant chain aggregates to root main and cyclic parent labels never loop infinitely`
  - `tests/r42-child-rollup.test.mjs` :: `R42-06: closed, archived, background, error, plain idle, and cross-host children never pull up main`
  - `tests/r42-child-rollup.test.mjs` :: `R42-07: 官方 needs_input/failed 优先于子会话聚合；已读 error 属官方 done，可被子会话等待/活动覆盖`
  - `tests/r42-child-rollup.test.mjs` :: `R42-08: plugin restart first reconcile (booted=false) with stale finished main and running child classifies running and suppresses gap fake-complete`
  - `tests/r42-child-rollup.test.mjs` :: `R42-09: reporter end-to-end passes serverId, isolates cross-host child, keeps local-child main running across view and emits 0 fake completion`

### REQ-11：与会话工作台新旧目标事实及 R57 重试节奏的跨插件契约（派单 154-B / R57）

- 状态：`active`
- 来源：派单 154-B（2026-12-23）修复新版工作台不再写 `loop` 后已暂停/已停目标被灵动岛一直拦截为运行中；R57 追加（`feat/r57-retry-plan` `7ef4158`，本轮移植到 v0.1.19 官方桶骨架 `feat/r57-retry-plan-v0119`）：工作台改为有界自动重试，等待重试时持久 `retryPlan` 且仍保留非终止 `obstruction`/`lastTurn.outcome=failed`，旧判断会把等待误报已停/完成；已受理重试则清计划/阻碍但 `lastTurn` 仍 failed。
- 原始需求：灵动岛必须正确理解旧版 ≤v0.2.1（只有 `loop`）、v0.3.x（无 `retryPlan` 的 154-B 事实）、R57（持久重试计划/已发出续跑意图）三代持久化文档；滚动升级互不误判，停止/暂停立即释放完成提醒，等待重试与限额长等待不显示已停、不误报完成，工作台停用很久后不永远显示运行中；同时保持 v0.1.19 官方状态桶为会话基础状态的唯一判定骨架。
- 验收场景与真实宿主契约：
  1. 旧格式 `loop` 规则：`stalled`（任一旧原因）＝已停释放 `completed`；`running/waiting/resuming` 在无 `paused`/终止或非终止 `obstruction`/停止事实覆盖时原样返回 `{loopState}` 且活跃；缺失/未知 loop 仍返回 `{loopState:null}`。R57 第三轮起旧 `running` 且 `continuationCount>=maxContinuations` 视为 workbench unknown/不续跑，释放 `null`；未达 max 仍保持旧滚动兼容。
  2. v0.3.x 无 `retryPlan` 保持现有行为：`paused===true`、普通 `obstruction`、`lastTurn.outcome` failed/canceled 且非切换中断仍为已停 `null` → idle+finished 立即 `completed`（0 延迟释放转换）；completed+意图/切换资格仍 active waiting/resuming；畸形/无效 `retryPlan` 或 `continuationIntent` 不得占岛、不抛错。
  3. **paused 与终止原因优先（R64×R57）**：`paused===true` 最高优先直接 null；终止原因来自工作台唯一来源的生成契约 `shared/session-workbench-goal-contract.generated.ts`（真实 `goalStopReasonSchema` + `decide()` 探针推导：user_stopped、no_progress、unrecoverable、too_frequent、retry_exhausted；`max_continuations` 仅只读兼容，`decisionByReason.max_continuations==="unknown"` 不属终止），即使残留旧 `loop.state="running"`、脏 `retryPlan`/意图也先判已停；`classify.ts` 不手抄原因清单。`obstruction.reason==="delivery_unknown"`（待发满10分钟未确认）同样立即 null，不冒充自动运行。
  4. **非终止阻碍/旧 loop 影子与活跃覆盖**：R64 的 `paused`、终止阻碍、`delivery_unknown`、其余任意 `obstruction` 与 `lastTurn failed/canceled` 非切换停止事实优先于残留旧 `loop` 影子（不能因 `loop.state="running"` 一直显示运行中）；但非终止 `obstruction`（network_timeout/turn_failed/quota_wait 等）不提前吞掉 R57 有效 `retryPlan` 或 `failed`+有效 `continuationIntent`，它们分别返回 `{loopState:"waiting"}`/`{loopState:"resuming"}`。
  5. **等待重试/限额长等待**：schema 形状有效的 `retryPlan`（id/reason/failures/firstFailureAt/mode 合法、at 非负整数）即使 `lastTurn=failed` 且存在非终止阻碍（network_timeout/turn_failed/quota_wait 等）仍返回 `{loopState:"waiting"}`；idle+official attention/finished 归 running、无提醒 idle（官方 done）也继续等待；限额已知重置（usage 窗口或真实文案时区）数小时及未知限额30分钟均不按“过期”误停。
  6. **重试已发出**：`lastTurn.outcome=failed` 且 `continuationIntent` 结构有效（key/turnId/at，合法可选 sentAt/messageId；sentAt 缺省=已写意图待落定）返回 `{loopState:"resuming"}`，不因上一回合 failed 当已停，并优先于旧 loop 影子；空/畸形意图退回 failed 已停路径。
  7. **陈旧计划宽限上限**：有效计划 `at` 未来或到期后 `RETRY_PLAN_STALE_GRACE_MS=1小时` 内（含边界）等待；超过1毫秒即释放为已停。依据：工作台正常在 `at` 当刻唤醒，最慢稳态重试/未知限额间隔30分钟，引擎唤醒定时器最长分片 `GOAL_RETRY_TIMER_CHUNK_MS=60分钟`；超过一小时仍未被消费只能是插件停用/失联，不能无限显示运行中。
  8. **R64 官方桶优先**：`classifyState(agent, context?, now?)` 仍先调用官方 `deriveAgentStateBucket`/`OFFICIAL_BUCKET_TO_ISLAND`；官方 `needs_input`/`failed` 直接返回，压过目标层（未读 error+有效 retryPlan 仍显示“出错”，待审批仍“待确认”）；已读 error 属官方 done，不在 error 生命周期被 retryPlan 复活。随后才在本机 `hasWaitingChild→waiting`、运行/等待→running、`hasActiveChild→running` 之后，于官方 `attention/idle` 与 `done/idle` 两个活跃分支调用 `readActiveUnstalledGoal(agent, now)`（两处都传 `now`）；`SessionTracker.reconcile(agent, nowMs)` 以第三参 `nowMs` 调 `classifyState(..., nowMs)`，并与官方 `officialStateBucket` 子会话层共存。
  9. **真实引擎夹具，不手写**：`tests/sw-goal-fixture.mjs` 直接 import `session-workbench` 的 `GoalEngine/parseGoalDoc/decide`（假时钟仅推进，生产 cadence/定时器路径），真实写入 `set/onTurnBefore/onTurnAfter/pause/到点续跑` 覆盖 16 个场景：fresh-draft、paused、completed-no-intent-yet、completed-continuation-pending、切号中断 canceled/failed、stopped-user-canceled、waiting-retry-network、waiting-retry-turn-failed、waiting-quota-reset-known（usage 第二来源）、waiting-quota-reset-known-text（真实时区文案）、waiting-quota-unknown、retry-accepted-awaiting-turn（到点真实定时器已发续跑）、stale-confirmed-intent、delivery-unknown、stopped-unrecoverable-login；另带旧格式 running@max 兼容向量。`tests/fixtures/session-workbench-goal-docs.json` 与 `shared/session-workbench-goal-contract.generated.ts` 由 `node tests/sw-goal-fixture.mjs --update` 从 `SESSION_WORKBENCH_ROOT=C:\ai-work\r57` 的真实 `shared/goal`/`GoalEngine` 生成；`producer`/`source`/场景 `provenance`/兼容向量与生成契约模块的提交号由生成器运行 `git -C <swRoot> rev-parse --short=7 HEAD` 动态取得（当前为正式 `v0.4.0` 提交 `744313a`），不再手写或沿用旧 `92b8aee` 常量，跨仓守卫仍按同一真实工作树重生成逐字/深度比对。`-v030.json` 保留 154-B 旧引擎真实产物作为两代兼容基线。
  10. **沿用并扩展跨仓漂移守卫**：测试运行期从 `SESSION_WORKBENCH_ROOT` 重新调用真实引擎，`deepEqual` 已提交夹具，并逐字比对生成契约模块与真实 schema/decide 推导结果；字段、终止集合、模式、文档形状或时钟边界漂移立即变红，须同步重新生成，不可手改 JSON/生成文件凑绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B/R57 跨仓漂移守卫：当前 session-workbench 引擎真实输出与夹具及生成契约逐字一致`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 新文档 paused/obstruction/lastTurn canceled/failed 均按已停释放 finished，不再永远显示运行中`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B lastTurn failed/canceled 且非 interruptedBySwitch 即使阻碍字段暂缺也按已停（由引擎产出文档派生隔离验证）`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 新文档 lastTurn completed 且未停止等同旧 waiting/resuming：保持活跃并吞掉中间 finished 完成提醒`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B interruptedBySwitch=true 的 canceled/failed 不视为已停，切换接力期间仍活跃`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 旧格式 loop 规则保持不变（三台主机滚动升级期同时支持新旧文档）`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 转换追踪：新文档从 running 到 paused/stopped finished 立即完成，completed+接力保持 running`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57 等待重试（临时各档）不显示已停、不误报完成；真正 idle+finished 仍归 running`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57 限额长等待：有真实重置（usage/时区文案）与未知限额三种持久计划在到期前后都保持运行中`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57 重试已发出：真实受理后的 failed+continuationIntent 视为续跑中（含未落定 sentAt），坏意图不掩盖已停`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57 已停/已暂停仍立即释放完成提醒：paused、手动停止、登录失效不可恢复均零延迟 completed`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57 v0.3.x 无 retryPlan 旧事实保持现有行为；格式无效的 retryPlan 不占岛`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57 过期很久的 retryPlan 有界宽限：at+1小时仍等待，超过1毫秒即释放，插件停用不永远显示运行中`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57×R64 官方桶优先：未读 error/待审批压过目标层，已读 error 不因 retryPlan 复活；paused/终止/非终止阻碍压过旧 loop 影子`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57×R64 清零重试与旧 loop：failed+有效意图优先为 resuming，过期意图/普通停止仍释放，SessionTracker 同源传 nowMs`

### REQ-12：灵动岛基础状态统一采用 Paseo 官方 deriveAgentStateBucket（派单 168 / R64）
- 状态：`active`
- 来源：主控派单 168（2026-12-23，独立于续跑重构；基线 `origin/dev` v0.1.18）。
- 原始需求：会话基础状态与页签、侧边栏一致，只从 `@getpaseo/protocol/agent-state-bucket`（锁 `0.22.4`）的 `deriveAgentStateBucket` 得出；删除自写优先级，灵动岛仅在官方桶之后做自己的显示适配。
- 验收场景与真实宿主契约：
  1. 官方六桶 `needs_input/failed/running/waiting/attention/done` 全部有测试；映射集中在 `OFFICIAL_BUCKET_TO_ISLAND`：`needs_input→waiting`、`failed→error`、`running→running`、`waiting→running`（灵动岛无独立等待类别）、`attention→completed`、`done→null`。待审批优先于未读错误，未读错误优先于 running；`failed` 只认 `requiresAttention===true && attentionReason==="error"`。
  2. 官方 `waitingOn` 输入优先于 `backgroundWork.runningCount/count` 回退，与 `getAgentWaitingOn` 一致。父会话本机 running 子会话聚合成运行中；本机 `needs_input` 子会话聚合成待确认；跨主机/归档/关闭/后台/已读 error/完成未读子会话不拉起父。仅上报主会话。
  3. 后置目标胶囊：活跃循环抑制中间完成并保持绿灯；`paused/obstruction/stalled/lastTurn failed|canceled` 停止事实释放 completed；后置层不得覆盖官方 `needs_input/failed`。普通已完成展示时长/退场、告警去重限流仍由 reporter 原有逻辑处理。
  4. 数据完整性：官方 `agents.list({subscribe})` 的 `agent_update.upsert` 是完整 `AgentSnapshotPayload`；分页 `AgentListItemPayload` 缺 `pendingPermissions/metadata`，故 fullList 对每个未归档/未关闭条目经公开 `PaseoAgentHandle.refresh()` 取完整快照；已归档或 `status="closed"` 条目不必逐个读取，直接按列表字段（随后被主会话过滤排除）；refresh 返回空/无 agent 即确认已不存在，只跳过该会话并清除其旧快照，不安排补读；不新增轮询定时器。
  5. 单会话 refresh 容错（派单 168 收尾）：任一会话在列表与读取之间被删除或单次读取抛错，不得让 `Promise.all` 整体失败、不得让整机停在旧值、不得静默丢掉仍存在的会话。瞬时失败只降级该会话：取列表精简数据与已有缓存快照中 `updatedAt` 较新者交给官方函数（时间相同/缺失时优先完整快照），其余会话照常按成功读取更新；降级会话随后由唯一可取消的退避补读链经同一公开 `ref.refresh()` 重读（2s→5s→10s→30s 封顶重复），拿到完整快照即升级并停表，不永久停在精简数据；`stop()` 清空全部补读定时器且之后零 refresh/零迟到上报；订阅完整 upsert/remove、后续 fullList 成功或确认删除/归档/关闭均取消对应补读；只有失败期间存在一次性 timeout，不新增常驻轮询间隔。
  6. 订阅断开恢复：目录订阅 error 后旧订阅释放、保留最近已知状态；主机仍在线时下一次回退 tick 先经完整快照对账恢复最新状态（旧 running 不滞留），到重订阅退避时刻自动重建新订阅并继续接收 upsert，无需人工操作或进程重启。
  7. 代报主机（relayHosts）同样经 `relay-manager` 为远端主机创建同一 `createReporter`，走同一官方桶判定、同一公开 `ref.refresh()` 完整快照及同一补读容错路径，仍写目标主机 sensor slug，`reporter` 为写入方本机 serverId，`hostLabel` 用配置显示名。
  8. 显示变化均为修正或官方对齐：旧 `status="error"` 即使已读也报错 → 官方仅未读 error（`requiresAttention=true && attentionReason="error"`）为 failed，已读后 done 退出灵动岛；`status="error"` 且未读原因 finished → 官方 attention 显示 completed；`initializing` 自行报 running → 官方 done 不上岛（带未读完成提醒时按官方 attention 显示 completed）；等待子会话/后台工作（`waitingOn>0`）→ 官方 waiting 桶仍映射 running（显示不变）；`paused:true`/obstruction/停摆等显式停止事实优先于残留旧 `loop.state="running"`，释放 completed；`requiresAttention=true` 但原因非 finished（如 null）旧不上岛 → 官方 attention 映射 completed；`attentionReason=permission` 即使 `requiresAttention=false` 旧不算待审批 → 官方 needs_input；已读 error 但仍在等待后台工作 → 官方 waiting 映射 running。分类器层 `closed + waitingOn>0` 映射 running，但主会话过滤器仍排除 closed，实际快照不上岛。文本/图标枚举未改。
- 验证级别：`auto`（隔离单测、官方函数逐桶对照、假 SDK 完整/精简载荷与回退；真实主机部署/运行未执行）
- 自动化验证：
  - `tests/r64-official-state.test.mjs` :: `R64-01 官方每个桶及完整优先级：classify只经 deriveAgentStateBucket 与集中映射表`
  - `tests/r64-official-state.test.mjs` :: `R64-02 灵动岛后置层：目标胶囊暂停/停止/受阻释放完成；活跃循环保留运行；待审批/未读错误不被覆盖`
  - `tests/r64-official-state.test.mjs` :: `R64-03 父会话与本机/其他主机子会话：官方 waitingOn 生效；仅本机非后台子会话保留灵动岛聚合`
  - `tests/r64-official-state.test.mjs` :: `R64-04 完整快照：分页精简 entry 缺 pendingPermissions，经公开 ref.refresh 补齐后才判官方桶；订阅推送不轮询`
  - `tests/r64-official-state.test.mjs` :: `R64-05 订阅断开而主机仍在线：fallback 对账用完整快照自动恢复并重建订阅，不停在旧的 running`
  - `tests/r64-official-state.test.mjs` :: `R64-06 代报主机：远端 server_id/slug 由本机插件作为 writer 上报，远端完整快照同样经官方桶判定`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-07 refresh 瞬时失败：失败会话先用精简数据，其余会话照常更新为完整状态；退避补读升级完整快照`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-08 refresh 返回空=确认已删除：只跳过该会话并清除旧快照，其余照常更新，不为它安排补读`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-09a refresh 失败时保留已有更新完整快照：较旧精简 running 不覆盖较新完整待审批 waiting；补读恢复最新`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-09b refresh 失败但列表精简项更新：取较新的精简状态，不被已有较旧完整快照拖回`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-10 补读退避 2s→5s→10s→30s 封顶并自动恢复；成功后停表，不新增常驻轮询`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-11 stop() 取消待补读退避并清空全部定时器，停止后不再 refresh 或上报`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-12 订阅完整 upsert 取消该会话待补读并立即采用新完整快照`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-13 已归档与已关闭会话不逐个 refresh：仅活跃会话取完整快照并计入`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-14 订阅断开而主机仍在线：回退对账先恢复完整状态，到退避时刻自动重建订阅并继续接收推送`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-15 relayHosts 代报经 relay-manager 与主流程同一 createReporter：同一官方判定与同一完整快照刷新`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-16 用户可见修正：已读错误不再显示“出错”，灵动岛为空且不发告警`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-17 用户可见修正：initializing 初始化中不上岛（不再自行当作运行中）`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-18 显示核对：等待子会话（官方 waiting 桶）显示为运行中`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-19 用户可见修正：暂停的目标优先于残留旧 loop 字段，释放已完成而不是运行中`
  - `tests/r64-refresh-resilience.test.mjs` :: `R64-20 其余官方对齐变化：attention(null)→completed、permission 原因→waiting、已读 error 仍在等待→running`

### REQ-13：工作台 R57 第三轮两端口径一致（派单156 R6）

- 状态：`active`
- 来源：会话工作台 R57 第三轮 R6（派单156）与独立终审 `review-r57-final.md` 第六节；原配套分支 `feat/r57-retry-plan` `7ef4158`，本轮移植到 v0.1.19 官方桶骨架 `feat/r57-retry-plan-v0119`（仅推新功能分支，不合 dev/main、不发版）。
- 原始需求：工作台的“状态未知/只能人工继续/过期孤儿计划”与灵动岛判定使用同一采样时刻与同一生成契约，岛不永久显示 running，也不在两端窗口/宽限边界早停或晚停。
- 验收场景与真实宿主契约：
  1. `stale-confirmed-intent`：已确认意图在30秒确认窗口内岛保持 running；到达窗口即与工作台 unknown(turn_unknown,action none) 一致释放活跃占位，空闲+finished 提醒呈现 completed，不假装自动续跑。
  2. `delivery-unknown`：待发满10分钟无结论，工作台 blocked(delivery_unknown,action none)，岛立即释放占位并保留完成提醒；不得被残留 continuationIntent 重新冒充 resuming；d472 无正文编号意图（有 messageId 无 text/action 且 sentAt 缺省）同样立即释放。
  3. 超期孤儿 retryPlan：工作台与岛共享 `retryPlanStaleGraceMs=3600000`（含边界仍活跃，超过1ms 工作台 unknown、岛释放）；`SessionTracker` 必须使用调用方采样时刻 `nowMs` 传入 `classifyState`，不得内部偷用墙钟。
  4. 旧 `running@max`：工作台唯一解析入口移除旧 loop 且不再落 max 阻碍、判 unknown 不续跑；岛对达到旧 max 的 running 文档释放，未达 max 的旧滚动兼容行为不变。
  5. 滚动发布顺序：先升级并启用工作台（写新事实/待发协议/延迟清理），观察一个确认窗口后再升级灵动岛；反过来先只升岛兼容旧字段。只升工作台时旧岛对 delivery_unknown/过期意图可能仍显示 running 至终态或旧宽限；只升岛时新岛对旧工作台不认识的 delivery_unknown 已能释放，旧工作台仍自行处理节奏。禁止两仓未完成同步前合 dev/发版。
- 验证级别：`auto`
- 自动化验证：
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57第三轮 R6 过期意图：窗口内仍续跑中，达到确认窗口即与工作台 unknown 一致释放；delivery_unknown立即释放`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57第三轮 R6 超期重试计划：工作台 unknown(turn_unknown) 与岛同一小时宽限边界释放`
  - `tests/session-workbench-goal-contract.test.mjs` :: `R57第三轮 R6 旧 running@max：工作台真实解析为 unknown/不续跑，岛释放而不是永久 running`

### REQ-14：R50 待确认卡片最高优先级等待与到期自动退场（派单 187）

- 状态：`active`
- 来源：用户定稿 R50（派单 187，2026-12-24，基线 `origin/main` `0db7356` / `v0.1.20`；与 `session-workbench` 派单 184、`remote-workspaces-sidebar` 派单 186 共享唯一权威元数据键 `agent.metadata["session-workbench-choices"]`，本仓常量 `SESSION_WORKBENCH_CHOICES_METADATA_KEY`）。
- 原始需求：当任意顶层主会话在 `session-workbench` 存在未回答的待确认卡片时，无论该会话当前是 `running`、`waitingOn > 0`、`attention`、`idle` 还是处于目标模式，灵动岛均必须最高优先级显示橙色待确认（`waiting`）；用户提交（含 `sendFailed: true`）、Agent 主动撤回/标已解决或卡片超过 `expiresAt` 过期后立刻退场恢复原状态；子会话绝不污染灵动岛或聚合提升父会话；到期后即使没有任何新 `agent_update` 事件也能自动重算并上报退出橙色；跨主机代报（`relayHosts`）经 `agents.list` 完整快照同样支持；插件停止/dispose 彻底清理定时器无泄漏。
- 验收场景与真实宿主契约：
  1. 防御性只读纯函数 `summarizePendingChoices(rawMetadataValue, now)` / `hasPendingUserChoices(agent, now)`（`server/pending-choices.ts`，并从 `server/classify.ts` 再导出）：仅顶层主会话（`isMainSession(agent)`）生效；文档须为非空对象、`doc.archivedAt == null`、`doc.cards` 为对象，逐卡收集同时满足 `card.submission == null`、`card.resolved == null`、`typeof card.expiresAt === "number" && Number.isFinite(card.expiresAt) && card.expiresAt > now` 的待确认卡，返回 `{ count, earliestExpiresAt }`。缺字段/畸形/异常 getter 防御降级为零且零崩溃；`archivedAt != null`、`status === "closed"`、background、子会话信号（`parentAgentId` / `paseo.parent-agent-id` / `paseo.parent-server-id`）、非有限或非数字 `expiresAt` 均不计。
  2. `classifyState(agent, context?, now?)` 在最前优先检查 `hasPendingUserChoices(agent, now)`：为真直接返回 `"waiting"`，压过 `running`、`waitingOn > 0`、目标模式活跃绿灯、未读 `error` 与 `completed`（与官方 `needs_input` 同级最高优先），并经既有 `SessionTracker` transition 驱动 waiting 告警令牌；为假（已提交、已撤回/标已解决、已过期、已归档、无键或损坏）完全回退原 `v0.1.20` 分类逻辑零回归。
  3. 提交语义：多张卡中答完 1 张仍剩 1 张保持 `"waiting"`；全部提交后即使某张 `sendFailed === true` 也因已有 `submission` 对象而立刻退回原状态；`resolved` 为 `withdrawn` / `answered_in_chat` / `superseded` 等任意非空值立刻退回原状态。
  4. 到期边界：`expiresAt === now` 即过期立即退场（严格 `expiresAt > now` 才算待确认）；`NaN` / `±Infinity` / 字符串 / null / 缺字段绝不占橙色。
  5. 子会话隔离：携带待确认元数据的子会话（`parentAgentId`、`paseo.parent-agent-id`、`paseo.parent-server-id` 标签任一信号）既不自己上岛为 `waiting`，也不把父会话提升为 `waiting` 或产生告警；`transitions.ts` 仍只聚合既有的本机子会话 `pendingPermissions`（官方 `needs_input`），不聚合 choices 元数据。
  6. 到期自动退场定时器（`server/reporter.ts` `createReporter` 实例级）：每次 `recompute` 后扫描当前 `agents` 中顶层主会话的最早 `earliestExpiresAt`，仅维护一个轻量 `choicesExpiryTimer`；有活跃待确认卡时按剩余毫秒数设置/刷新，单次延迟上限 `CHOICES_EXPIRY_MAX_DELAY_MS = 2147483647`（32 位 `setTimeout` 安全上界）分段，超长 TTL 到点分片重算并续排剩余；到期回调无新事件也触发 `recompute(true)`，状态变化立即快照上报退出 `"waiting"`；提交/撤回/归档/移除或重新计算后自动清除或重排；`start()`/`stop()` 彻底清理，`stop()` 后零回调零迟到写入。本机与 `relayHosts` 每个代报实例均走同一 `createReporter` 路径，无需独立定时器。
  7. 发送集成：运行中主会话从 running 变为带待确认卡时，`SessionTracker` 产生 `running -> waiting` 告警转换，reporter 立即取消去抖并在单快照中携带非空 `alert_token` 与 `state: "waiting"`；提交/撤回/归档后快照恢复原状态（普通变化走既有 1s 去抖）；到期由定时器立即上报恢复 running。
  8. 跨主机代报：`relayHosts` 实例经 `agents.list` 完整快照读取远端主会话 `metadata`，同样把远端待确认主会话写为 `waiting` 到目标 slug（`host_label` 为配置显示名、`reporter` 为写入方本机 serverId），到期自动恢复；远端子会话的 choices 元数据同样不进入代报快照。
- 验证级别：`auto`
- 自动化验证：
  - `tests/r50-pending-choices.test.mjs` :: `R50 contract: metadata key constant and pure helpers are exported`
  - `tests/r50-pending-choices.test.mjs` :: `R50 summarizePendingChoices counts only unanswered unexpired cards and reports earliest expiry`
  - `tests/r50-pending-choices.test.mjs` :: `R50 summarizePendingChoices defensive: malformed, missing and hostile shapes degrade to zero without throwing`
  - `tests/r50-pending-choices.test.mjs` :: `R50 hasPendingUserChoices is true only for top-level main sessions with active cards`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: pending choices turns idle/done main session into waiting`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: pending choices outranks running`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: pending choices outranks waitingOn > 0`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: pending choices outranks unread error`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: pending choices outranks completed attention`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: pending choices outranks active goal mode green light`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: submitting one of two cards keeps waiting; submitting all (including sendFailed) restores original state immediately`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: agent resolved withdrawn/answered_in_chat/superseded restores original state immediately`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: expired cards (expiresAt <= now or non-finite/non-numeric) never hold waiting`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: archived doc or closed/archived session with pending cards never reports waiting and degrades safely`
  - `tests/r50-pending-choices.test.mjs` :: `R50 classify: malformed or missing choices metadata restores original classification without throwing`
  - `tests/r50-pending-choices.test.mjs` :: `R50 children: child with choices metadata never enters island under parentAgentId, parent-agent-id or parent-server-id labels`
  - `tests/r50-pending-choices.test.mjs` :: `R50 children: child choices metadata does not escalate the parent to a waiting alert while real pendingPermissions rollup still works`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 reporter: pending choices on a running main session raises an immediate waiting alert snapshot`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 reporter: submitting one of two cards keeps waiting; submitting all (including sendFailed) restores running in the snapshot`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 reporter: agent resolved and archived pending choices both leave waiting on the next update`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 timer: single expiry timer tracks the earliest pending card across sessions and re-arms on submit/resolve`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 timer: expiry beyond the 32-bit setTimeout range is armed in bounded chunks`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 timer: real timer expiry with no new events recomputes and reports exit from waiting`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 timer: stop/dispose clears the expiry timer with zero leaks and zero late reports`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 relay: relayed host pending choices is reported as waiting on the target sensor and expires automatically`
  - `tests/r50-expiry-timer.test.mjs` :: `R50 relay: remote child choices metadata never enters the relayed snapshot or escalates its parent`

### REQ-15：A-01 有界有序停机与零 SDK 裸 console.error（派单 207-A / audit-205-a 必修）

- 状态：`active`
- 来源：派单 207-A（reporter 子执行者，依据权威审计 `audit-205-a.md` A-01/C-03/C-04；2026-12-24，仓库 `paseo-island-reporter` dev `dd98f4c` v0.1.21；不提交/不发版/不改版本号）。
- 原始需求：停止、更新或卸载插件（含 relayHosts 代报实例增删/重启/宿主卸载）时，绝不能触发 `@getpaseo/client@0.22.4` `createPaseoApi` 的 abort 回调裸 `console.error("API subscription cleanup failed", AggregateError)` 打印两份整栈（内层 `DAEMON_CONNECTION_LOST`）；必须显式有序释放 routed API → origin API → origin lean client，同时保留 connect 尚未完成阶段的 abort 取消防护（RPT01）；`stop()` 支持异步有界、幂等、旧同步调用方不产生未处理拒绝；即使远端释订挂起，超时后仍关闭 client 且无任何未处理拒绝或 SDK 裸异常输出。
- 验收场景与真实宿主契约：
  1. **生命周期所有权唯一（`server/daemon.ts`）**：`connectLocalDaemon(signal)` 的停止信号只在 `connect()` 尚未交付前注册 abort→`client.close()`；`client.connect()` 成功且未 abort 后立即 `detachAbort()` 并调用 `createPaseoApi(client)`（不传 `{ signal }` 或任何可 abort scope signal）。`LocalDaemon` 暴露 `isConnected()`（origin lean client 状态）与幂等 `close()`：先 `try api.dispose()` 并 `settleWithin(..., STOP_RELEASE_TIMEOUT_MS=1500)`，再有界 `client.close()`（`STOP_CLIENT_CLOSE_TIMEOUT_MS=1000`）；所有拒绝（含超时后才拒绝的 memoized dispose）均被消费。transport 已断连时 SDK owned release 走本地静默成功，不发死连接帧。
  2. **`createReporter().stop()` 异步有界签名（`server/reporter.ts`）**：返回 memoized `Promise<void>`（重复调用同一 Promise），永不 reject（旧同步调用方不 await 也不产生 unhandledRejection）。同步前缀先 `stopped=true`、移除设置/观察监听、清 connect/snapshot/refresh/choices/heartbeat/tick 定时器、立即 `stopController.abort()` 中止在途 HA POST；异步段仅在 origin 仍打开且 connected 时先发/等待 routed 目录订阅释放（与 `daemon.close()` 共用 SDK memoized handle），再有界等待 `daemon.close()` 完成 routed API→origin API→origin lean client 的顺序释放，并有界（`STOP_TEARDOWN_BUDGET_MS=4500`）等待在途 `start()`/connect 取消收尾。清理异常全部 `catch`。
  3. **relay 有序关闭（`server/relay.ts`）**：`connectRoutedDaemon(serverId, signal)` 在 origin connect 与 `hosts.client()` 等待路由阶段保留 RPT01 abort 防护（pending 时 abort 立即 AbortError、有序关闭 origin、迟到 routed API 被 dispose）；routed API 交付的同一 fulfilled continuation 内同步 `detachAbort()`，signal 不再抢跑关闭 origin。`close()` 幂等：若 `local.isConnected()` 为假先让事件循环一拍使 routed transport 观察到 origin 断连再 dispose（本地静默释放，不向死 origin 发帧）；否则先在 origin 仍打开时 `api.dispose()`（有界 1500ms；其内部同步移除 SDK origin lifetime abort listener，随后 origin `api.dispose()` 的 `lifetime.abort()` 不会触发 SDK 裸 `console.error`），再调用 `local.close()` 有界释放 origin API 并关闭 origin lean client；任何阶段超时/拒绝均被吞掉，超时后才拒绝的 dispose 仍被 `settleWithin` 消费。
  4. **relay-manager/入口接线（`server/relay-manager.ts`、`index.server.ts`）**：`relay-manager.stop()` 同步标记 stopped、清重试 interval、退订设置监听并对当前全部实例发起 `reporter.stop()`，返回 memoized 永不 reject 的 Promise，等待所有实例及 reconcile 中已启动的移除/重启 teardown（`stopping` 集合）各自有界有序完成；reconcile 移除/显示名变化重启时 `await pendingStop` 后才继续/启动替代实例，stop 与 reconcile 并发时不得再创建新实例。`index.server.ts` 卸载回调返回 `Promise.allSettled([relays.stop(), reporter.stop()])` 派生的永不 reject Promise；宿主不支持返回 Promise 时忽略返回值也不会 unhandledRejection。
  5. **真实 SDK 对抗夹具（`tests/rpt-a01-stop-cleanup.test.mjs`）**：真实 `@getpaseo/client@0.22.4` + 进程内真实 `ws.WebSocketServer` 假守护进程（`ownedSubscriptions/connectedHosts/backgroundWorkspaces` 能力、真实 `fetch_agents_request`/`fetch_agents_response`/`subscription.release.request|response`/`hosts.route.*` 线协议、路由内层同样经严格 `SessionInboundMessageSchema` 校验），真实调用 `connectLocalDaemon`/`connectRoutedDaemon`/`createReporter`/`createRelayManager` 并建立真实 owned 目录订阅；捕获 `console.error`/`console.warn` 与 `unhandledRejection`，跟踪全局 timer 与 stop signal 监听。覆盖：正常连接态 routed 代报停机（延迟 routed release 响应，断言响应送达时 origin 仍 open 且先于 origin-close、1 次 routed 释订、无重连）、本机 origin 连接态停机（延迟 origin release，断言先于 origin-close 完成）、transport 已断连态停机（服务端离线+强制断开并观察到 SDK 重连尝试，停机后零网络释订、零新拨号、timer 清空）、远端 release 永久挂起（有界返回且即使超时仍关闭 origin、之后不出现未处理拒绝/裸 console.error）、relay-manager 多实例真实停机、reconcile 移除真实实例有序关闭且保留实例继续在线。所有场景断言 `console.error` 0 次、0 份异常栈、`console.warn` 无多行/清理失败泄漏、0 个 `unhandledRejection`、正常路径 <3s、监听/timer 清理。
  6. **最低宿主底线与日志收敛（C-03）**：`paseo-plugin.json` `requirements.paseo` 精确 `>=0.22.4`（同步门禁 `sync-gates --check` 校验）；`server/daemon.ts` SDK logger 使用共享模板 `createSanitizedSdkLogger({ maxLength: 200, minLevel: "info", sink: console.warn 单行 })`；派单 215-B 已移除 207-A 本地幂等 `redactResidualEmails`，普通邮箱与句末标点邮箱脱敏由 213-M 共享母版在限长前统一完成，断言见 REQ-08 验收 7 与绑定 `C-03/EMAIL1..4` 及 215-B reporter 回归。
- 验证级别：`auto`
- 自动化验证：
  - `tests/rpt-a01-stop-cleanup.test.mjs` :: `A-01 routed reporter stop: releases routed API while origin is open, then closes origin with zero SDK console cleanup noise`
  - `tests/rpt-a01-stop-cleanup.test.mjs` :: `A-01 local origin reporter stop: awaits origin API release while connected, then closes the lean client`
  - `tests/rpt-a01-stop-cleanup.test.mjs` :: `A-01 routed reporter stop when transport is already disconnected: silent local release, bounded, zero console noise`
  - `tests/rpt-a01-stop-cleanup.test.mjs` :: `A-01 routed reporter stop with hung remote release: bounded timeout still closes origin, no unhandled rejection, no SDK console.error`
  - `tests/rpt-a01-stop-cleanup.test.mjs` :: `A-01 relay-manager stop: every real relay instance releases its routed API before closing its origin, zero console noise`
  - `tests/rpt-a01-stop-cleanup.test.mjs` :: `A-01 relay-manager reconcile removal: removed real relay instance releases routed API before origin close while the kept instance stays up`

## 非目标与显式取舍

- 不单独发 `/api/events/paseo_island_transition`：告警令牌随快照单请求原子送达，避免跨 HA 去抖窗口连推两次。
- server-only，无客户端 UI；不修改宿主程序文件。
- 部署取舍：cage 不装/不启用 reporter，由公司-pc 代报（relayHosts），保证同一传感器单一写入方（用户确认）。
- 不伪造数值余量；快照仅状态与计数。

## 需求变更记录

- `2026-12-24`（派单 224-C：224-M 正式母版续同步、默认遮蔽收紧回归与 SW 夹具来源刷新；基线 dev v0.1.21 `44a3142`，仅普通推送 `origin dev`、版本保持 0.1.21、不改 main/tag、不跑 release、不装机）：经 `node scripts/sync-gates.mjs --apply --repos session-workbench,remote-workspaces-sidebar,cross-host-orchestrator,dsh-orchestrator,paseo-island-reporter` 仅同步本批五仓；本仓 `shared/private-text-redaction.ts`（SHA-256 `615c3dcf…`）与 `tests/fixtures/path-redaction-vectors.json`（475 条，SHA-256 `728c3557…`）与 224-M 正式母版逐字节一致；**当前向量计数 475 条**（原 444 条 + 31 条 `d224-*`），历史条目数字保持原样。224-M 邮箱脱敏默认遮蔽、仅保留三类整域名例外（80 项未委派资源扩展名、数字密度资源名、预发布标识受限的完整版本号）并新增 `emailPlaceholder` 回调（本仓未使用回调，仍为默认 `[邮箱已隐藏]`）。`tests/fix-215b-email-master.test.mjs` 追加两条 224-M 强回归（只在同步后的母版上验证，未另测旧副本红基线）：经 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog` 与真实生产等价 SDK logger 精确断言并幂等，收紧侧覆盖混写 IDN、版本前缀真实 TLD、`dev`/`next`/`zip` 等非词表真实 TLD 与 `com1`/`co1m`/`com2024年` 数字尾标签整封遮蔽并保留外部标点/词缀/正文；放宽侧回归锁定完整版本、资源扩展名、数字密度资源名、非地址令牌与非邮箱形态原样。既有测试期望零变更；REQ-08 新增验收项 10 与两条绑定。本次在 session-workbench 提交推送最新 dev（`f6683b0`）后按既有规范执行 `node tests/sw-goal-fixture.mjs --update` 刷新跨仓夹具：`tests/fixtures/session-workbench-goal-docs.json`（19 处：producer、contract.source、16 个真实引擎场景 provenance、1 个旧版兼容向量 provenance）与 `shared/session-workbench-goal-contract.generated.ts`（1 处 source）共 20 处来源标签由上一记录 `af9993f` 更新为 `f6683b0`，其余字节零变化（16 场景、1 兼容向量、停止原因/决策映射与判定值不变）；随后 `node tests/sw-goal-fixture.mjs` 无更新模式对照一致。全套门禁经 `suite-lock.mjs` 串行执行通过；证据日志见 `artifacts/self-check-204/fix-224c/`（不入 Git）。

- `2026-12-24`（派单 220-B 阶段二：220-M 定稿母版同步与五类边界回归；基线 dev v0.1.21 `a258408` + 阶段一补充改动，仅普通推送 `origin dev`、版本保持 0.1.21、不改 main/tag、不跑 release、不装机）：经 `sync-gates --apply --repos`（仅五仓）同步定稿母版 `shared/private-text-redaction.ts`（SHA-256 `f165b1e5…`）与 444 条 `tests/fixtures/path-redaction-vectors.json`（SHA-256 `a711ddcb…`）；**当前向量计数 444 条**，215/217/218 历史条目数字保持原样。`tests/fix-215b-email-master.test.mjs` 追加两条 220-M 强回归（旧副本红基线 5/7 → 同步后定向 7/7 绿），经 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog` 与生产等价共享 SDK logger 精确断言并幂等：`"alice@example.com"@example.org` → `[邮箱已隐藏]`；`user@[192.168.1.1]` → `[邮箱已隐藏]`；`alice@example.网站优化` → `[邮箱已隐藏]优化` 保留「优化」；`alice@example.mov` → `[邮箱已隐藏]`；`clip@2x.mov` 原样保留。REQ-08 新增验收项 9 与两条绑定；后续按既有做法刷新跨仓夹具来源并重跑 reporter 门禁；全套门禁经 `suite-lock.mjs` 串行执行通过；证据 `artifacts/self-check-204/fix-220b/stage2/`（不入 Git）。
- `2026-12-24`（派单 220-B 阶段一：219-Z1-05 文档历史更正，版本保持 0.1.21，仅文档改动）：按 `HEAD^` 原文把 `OVERVIEW.md` 派单 215-B 条目与 `REQUIREMENTS.md` 本记录下方派单 215-B 历史条目的共享向量数由 218-B 误改写的 353 恢复为当时真实的 292（`tests/fixtures/path-redaction-vectors.json`（292 条向量））；218-B/217-M 历史条目保持 353（派单 220-B 阶段二已同步 220-M 定稿母版，当前状态向量为 444 条）。五仓 `mkdtemp`/`os.tmpdir` 横扫复核本仓 `tests/`：所有夹具均在 `finally`/`t.after`/`afterEach` 中等待删除且不吞错，无其他泄漏夹具、无有意保留的 `%TEMP%` 证据目录。未改运行时代码/依赖/版本/`scripts/`/共享脱敏母版。补充结构清扫：将误置在 `## 需求变更记录` 标题之前的 218-B 变更记录移回标题之后；REQ-08 第 8 条编号验收项移回 `- 验证级别` 之前；只移动整行、不改写任何内容，移动前后每文件物理行排序多重集完全相等。阶段一证据见 `artifacts/self-check-204/fix-220b/`（不入 Git）。

- `2026-12-24`（派单 218-B，阶段二终轮收敛 B 批，基线 dev v0.1.21 `c6c53f5`，仅推 `origin dev`、版本保持 `0.1.21`、不改 main/tag/不跑 release/不装机）：经 `node scripts/sync-gates.mjs --apply --repos paseo-island-reporter` 续同步 217-M 共享脱敏母版（SHA-256 `dbf9a776…`）与 353 条向量；`tests/fix-215b-email-master.test.mjs` 追加两条 218-B 强回归锁定生产等价共享 SDK logger 与本地漏斗对连字符后缀、IDN TLD、atext 特殊字符、带引号 local-part 的精确遮蔽与 CJK TLD 尾词「失败」保留，以及 `icon@2x.webp`/`left-pad@1.3.0-rc` 不误伤。跨仓夹具以真实工作台最新 `dev` 提交执行 `node tests/sw-goal-fixture.mjs --update`，仅 provenance/source 标注刷新，16 场景/1 兼容向量/契约判定值零变化（无契约变更）。先红后绿与全套门禁日志见 `artifacts/self-check-204/fix-218b/`（不入 Git）。

- `2026-12-24`（派单 215-B，EMAIL-01 / Z2-211-01/02/06；基线 dev `v0.1.21` `7e238ca`，仅推 `origin dev`、版本保持 `0.1.21`、不动 `main`/不打 tag/不运行 release/不装机）：经 `node scripts/sync-gates.mjs --apply --repos paseo-island-reporter` 同步 213-M 共享脱敏母版 `shared/private-text-redaction.ts` 与 292 条 `tests/fixtures/path-redaction-vectors.json`；删除 `server/log-hygiene.ts` 的 207-A 本地 `redactResidualEmails`（含字符集/裁剪/校验实现）并让 `redactSensitive`/`errorDetail`/`cappedDetail`/`formatSdkLog`/`stableSdkMessageKey` 只经共享母版，`server/daemon.ts` 生产 SDK logger 仅保留共享 `createSanitizedSdkLogger({ maxLength:200, minLevel:"info", sink: console.warn 单行 })`，不再在 sink 后置兜底。新增 `tests/fix-215b-email-master.test.mjs`：旧代码上红（生产等价共享 logger 在 200 字边界把邮箱切成 `alice@ex…` 等片段 128–131 共 4 例，且本地兜底误遮 `icon@2x.webp`/`left-pad@1.3.0-rc`），修后 221/221 前缀零明文/片段泄漏且资源名/版本保留；同步更新 `tests/log-hygiene.test.mjs` 的 `C-03/EMAIL4` 为共享母版口径。先红后绿与完整门禁证据见 `artifacts/self-check-204/fix-215b/`（不入 Git）。另因工作台快进至已发布 v0.5.4（`53c7cb7`），以真实 GoalEngine 执行 `node tests/sw-goal-fixture.mjs --update` 同步 `tests/fixtures/session-workbench-goal-docs.json` 与 `shared/session-workbench-goal-contract.generated.ts` 的来源标注（a6c63fb→53c7cb7，16 场景/1 兼容向量/判定值零变化）。
- `2026-12-24`（派单 207-A，reporter 子执行者，audit-205-a A-01 必修/C-03/C-04；只改 `paseo-island-reporter` dev 基线 `dd98f4c` v0.1.21 工作树，不安装/重载线上插件、不改 package.json/package-lock.json 版本号、不打 tag、不运行 release）：**A-01 先红后绿**——新增真实 `@getpaseo/client@0.22.4` + 进程内真实 ws 假守护进程对抗测试 `tests/rpt-a01-stop-cleanup.test.mjs` 6 条。旧代码真实红基线 `artifacts/self-check-204/fix-207a/reporter/red-a01.log`：6/6 失败，其中 routed 连接态、远端 release 挂起各真实捕获 2 份、relay-manager 停止真实捕获 4 份 `API subscription cleanup failed AggregateError: Failed to release API subscriptions`（内层 `DaemonConnectionError: Transport not connected`、`code: 'DAEMON_CONNECTION_LOST'`、`serverId:'srv_ORIGIN_A01'`）完整栈，本机 origin 连接态/manager `stop()` 另红在旧同步返回 undefined。修复：`server/daemon.ts` 停止信号仅保留至 connect 交付（RPT01 取消连接防护），交付立即 `detachAbort()` 且 `createPaseoApi(client)` 不传 scope signal；新增 `settleWithin` 与有界常量 `STOP_RELEASE_TIMEOUT_MS=1500`/`STOP_CLIENT_CLOSE_TIMEOUT_MS=1000`/`STOP_TEARDOWN_BUDGET_MS=4500`；`LocalDaemon` 增 `isConnected()` 与幂等有序 `close()`（先有界 dispose API，再有界 close lean client，全部拒绝被消费）。`server/reporter.ts` `stop(): Promise<void>` memoized 幂等永不 reject，同步停全部 timer/监听并 abort 在途 POST，异步先尽力释放订阅再有界 await daemon.close 与在途 start 清理。`server/relay.ts` 交付即解绑停止信号，close 先在 origin 打开时 `api.dispose()`（有界，内部先移除 SDK owner 生命周期 abort 监听）再 `local.close()`；已断连时让出一拍使 routed 走本地静默释放；挂起超时仍关闭 origin 且迟到的拒绝仍被 `settleWithin` 捕获。`server/relay-manager.ts` `stop()` 返回 memoized Promise 等待全部实例与 reconcile 移除/重启中的 `stopInstance`；reconcile `await pendingStop` 后才继续/启动替代实例。`index.server.ts` 卸载回调返回 `Promise.allSettled([relays.stop(), reporter.stop()])` 派生 Promise。绿基线 `green-a01.log`：6/6 全绿，所有场景 `console.error` 0、异常栈 0、`unhandledRejection` 0、`console.warn` 无多行/清理失败泄漏，正常有界清理 310–595ms（含 event loop 建立真实订阅/路由），断连停机总测试 2147ms（其中等待 SDK 真实重连尝试约 1.8s，stop 本身有界），远端释放永久挂起 stop 实测约 3.46s 后仍关闭 origin 且无任何未处理拒绝；routed release 响应在 origin 仍打开时送达并先于 origin-close，timer/listener 清理断言通过。**C-03**——`paseo-plugin.json` `requirements.paseo` `>=0.22.2`→`>=0.22.4`；根 `node scripts/sync-gates.mjs --apply --repos paseo-island-reporter` 仅作用本仓，同步模板门禁脚本与 `server/local-daemon-connection.ts`（证据 `c03-sync-apply.log`）；`daemon.ts` 改用模板 `createSanitizedSdkLogger({maxLength:200,minLevel:"info",sink:console.warn})` 并在 sink 叠加本地幂等 `redactResidualEmails`，保留 `log-hygiene.createSdkLogger` 为历史兼容/测试漏斗并注释一致性，不改 sync 文件。**残余邮箱兜底**——按 lead 发现共享线性遮罩漏 `alice@example.com.`，`server/log-hygiene.ts` 新增本地幂等线性 `redactResidualEmails`，`redactSensitive`/`errorDetail`/`cappedDetail`（先共享脱敏+残余兜底再严格限长）/`formatSdkLog`/`createSdkLogger` 均套用；`relay-manager.ts` 启动日志 label 经 `redactSensitive`，`index.server.ts` 日志包装统一 `redactSensitive`；新增 `C-03/EMAIL1..4`（含 `alice@example.com.`/`bob@example.com`），旧 `local-daemon-connection/audit-146/log-hygiene` 全绿。**C-04**——`OVERVIEW.md` 顶部新增 `### Unreleased` 记录 A-01 与底线抬升，R50 改为已在 v0.1.21 发布，能力与边界当前支持 `>=0.22.4`，历史旧版本号保留；`REQUIREMENTS.md` 新增 REQ-15 与 6 条 A-01 绑定、REQ-08 验收 7 与 4 条邮箱绑定。**门禁实测**（日志均在 `artifacts/self-check-204/fix-207a/reporter/`）：`typecheck.log` PASS；`check-host-compile-managed.log` PASS(`--managed-install`, serverBytes=4937083, compileMs=76465)；`build-check.log` PASS（`npm run build:check` 经 `subst T:` + cmd cwd 运行，host=0.22.4 installedSdk=0.22.4 serverBytes=4937083 compileMs=11141；默认 cwd 因 workspace 根 `E:\ai-workspace\杂项\package.json` 被外部误建为 0 字节（10:48:27，非本轮创建/未删改）导致 esbuild 读 `../../package.json` EOF 的原始失败保留在 `build-check-retry.log`）；`check-requirements.log` PASS(active=15 bindings=153)；`check-docs.log` PASS(pin=0.22.4 version=0.1.21)；`check-log-sanitize.log` PASS(files=72 sanitizers=3)；`check-ui-contract.log` PASS；`sync-gates-check.log` PASS；A-01+旧 RPT01/relay/日志定向套件全绿。**跨仓夹具来源同步收尾**：工作台 A 组提交 `a6c63fb` 后（其 `newGoalDoc/GoalEngine` 场景输出与旧夹具叶子零差异，仅来源标签不同）以真实引擎执行 `node tests/sw-goal-fixture.mjs --update` 重新生成 `tests/fixtures/session-workbench-goal-docs.json` 与 `shared/session-workbench-goal-contract.generated.ts`（仅 `producer/source/provenance/swRoot` 20 处标签更新，16 场景/1 兼容向量/判定值零变化，`fixture-update-from-a6c63fb.log`）；最终 `npm test` 260/260 全绿（`npm-test-final.log`）。此前 `npm-test.log` 的 259/260 红仅为工作台 HEAD/路径来源标签漂移（旧夹具记录 `744313a`/`C:/ai-work/r57`），非本仓行为回归，未绕过/未删测试。证据目录不入 Git，版本号保持 `0.1.21`。
- `2026-12-24`（派单 187，R50 灵动岛消费接入待确认卡片最高优先级与到期自动退场；独占 worktree `C:\ai-work\island-r50`，分支 `feat/r50-pending-choices-island`，基线 `origin/main` `0db7356b11754cac47edb39303f172c4d8abba69` / `v0.1.20`，仅普通推送功能分支，不合 dev/main、不发版、不打 tag、不安装主机，插件版本保持 `0.1.20`、SDK 保持 `0.22.4`）：先读 `REQUIREMENTS.md`、`server/classify.ts`/`filter.ts`/`agent-fields.ts`/`transitions.ts`/`reporter.ts`/`relay-manager.ts` 及 `session-workbench` 权威 `shared/choices.ts` 后写出 26 条 R50 自动化用例；旧生产代码红基线 `artifacts/self-check-133/fix-187/red-r50-island.log` 为 24 红 2 绿（仅两条纯防御性负向守卫在旧代码上天然通过，其余最高优先级、提交/撤回/归档/过期、真实定时器到期与清理、代报均失败）。实现：新增 `server/pending-choices.ts`（唯一常量 `SESSION_WORKBENCH_CHOICES_METADATA_KEY`、防御性只读 `summarizePendingChoices`/`pendingChoicesSummary`/`hasPendingUserChoices`）；`server/classify.ts` 在 `classifyState` 最前优先判 `hasPendingUserChoices` → `"waiting"` 并再导出契约；`server/reporter.ts` 新增实例级单一定时器 `choicesExpiryTimer`（`scheduleChoicesExpiry`/`clearChoicesExpiryTimer`/`earliestPendingChoicesExpiry`，`CHOICES_EXPIRY_MAX_DELAY_MS=2147483647` 有界分片，`recompute(true)` 到期立即重算上报，`start`/`stop` 清理）；`transitions.ts`、`filter.ts`、`relay-manager.ts`、`index.server.ts` 零改动（子会话隔离与代报复用既有同一 `createReporter` 路径）。新增 `tests/r50-pending-choices.test.mjs` 17 条与 `tests/r50-expiry-timer.test.mjs` 9 条，修复后定向 26/26 全绿；同步 REQ-14、测试绑定与 OVERVIEW `### Unreleased`。全套门禁经 `suite-lock.mjs` 零绕过，证据 `artifacts/self-check-133/fix-187/gates-r50-island.log`（不入 Git）。
- `2026-12-24`（派单 179，`paseo-island-reporter v0.1.20` 零绕过发版，配套 `session-workbench v0.4.0`）：发版前核实 `origin/main`/`origin/dev`=`2bde72e`（v0.1.19）、`C:\ai-work\r57` 只读 HEAD=`744313a`（tag v0.4.0）；以 `SESSION_WORKBENCH_ROOT=C:\ai-work\r57` 先试生成对照 `33e93a8` 夹具：原始差异仅 19 处来源标签，归一化后 0 叶子差异，`shared/goal` 契约/16 场景/1 兼容向量判定值零变化；执行 `--update` 后 provenance/source 统一为 `paseo-session-workbench 744313a …`。插件版本由 `scripts/release.mjs 0.1.20` 统一升至 `0.1.20`（package.json、package-lock.json、paseo-plugin.json、shared/version.ts、OVERVIEW 版本标题），SDK 保持 Paseo `0.22.4`、`requirements.paseo` 保持 `>=0.22.2`；全套门禁经 `suite-lock.mjs` 零绕过执行，证据 Git 外 `artifacts/self-check-133/fix-154/evidence-168/release-v0120.log`；合 dev/main、附注标签 `v0.1.20` 并普通原子推送，不在发版流程安装任何主机，四机滚动上线由主控协调。
- `2026-12-23`（派单 175，分支 `feat/r57-retry-plan-v0119`，骨架仍为 `origin/main` `2bde72e` / v0.1.19，仅推功能分支不合 dev/main、不发版、不打标签、不升级主机插件）：公司-pc 及全部四台主机已升级 Paseo 0.22.4；`package.json` runtime `dependencies.@getpaseo/client`、`dependencies.@getpaseo/protocol` 与 dev `@getpaseo/plugin` 精确由 0.22.3→0.22.4，`package-lock.json` 由 npm 解析同步 root pins、`client/plugin/protocol/relay` 四包 version/resolved/integrity 与依赖/peer 字段为 0.22.4（传递 `@getpaseo/relay` 同步 0.22.4），插件版本保持 0.1.19、`requirements.paseo` 保持 `>=0.22.2`。`C:\ai-work\r57` 推进至最终待放行 `974973d`：刷新前以 `SESSION_WORKBENCH_ROOT=C:\ai-work\r57` 生成并与 `de122d2` 夹具比对，原始差异仅 19 处来源标签（producer/source/16 场景 provenance/兼容向量），归一化提交号后 **0 叶子差异**，16 场景+1 兼容向量+生成契约判定值零变化；执行 `node tests/sw-goal-fixture.mjs --update` 后来源统一为 `paseo-session-workbench 974973d …`，跨仓守卫 18/18 绿。完整门禁日志 `artifacts/self-check-133/fix-154/evidence-168/r57-0224-gates.log`（不入 Git）。
- `2026-12-23`（R57 配套最终刷新，分支 `feat/r57-retry-plan-v0119`，基线发版骨架仍为 `origin/main` `2bde72e` / v0.1.19，仅推功能分支不合 dev/main 不发版）：`C:\ai-work\r57` 已更新至合并 v0.3.3 后的最终 R57 整改提交 `26e387e`；以 `SESSION_WORKBENCH_ROOT=C:\ai-work\r57` 先试生成对照 `747df95` 已提交夹具，16 场景+1 兼容向量及生成契约判定值逐字段一致（`shared/goal` 契约/行为无变化，`contract.swRoot` 与 `provenance` 外零差异）。将 `tests/sw-goal-fixture.mjs` 的旧硬编码 `92b8aee` 改为 `resolveWorkbenchRevision(swRoot)` 动态读取实际 worktree `git rev-parse --short=7 HEAD`，同步 producer/source/场景 provenance/兼容向量/生成契约/测试标题与文档（测试标题改为通用“当前 session-workbench 引擎”避免再写死提交号）；重新 `--update` 后所有来源标注为 `26e387e`，生成契约模块 `source` 同步为 `26e387e`，归一化提交号后夹具与生成模块同 `747df95` 完全一致。契约守卫运行时新生成与提交夹具/生成模块零差异；待 `105ec3ec` 终审放行后与工作台一起发版（若最终工作台 HEAD 再推进只需重跑 `--update`，provenance 自动跟随）。
- `2026-12-23`（R57 配套移植到 v0.1.19，基线 `origin/main` `2bde72e` / v0.1.19，新分支 `feat/r57-retry-plan-v0119`，仅推新功能分支不合 dev/main 不发版）：以 R64 官方 `deriveAgentStateBucket` 桶为骨架手工并入 `feat/r57-retry-plan` `7ef4158` 的 R57 目标事实逻辑——保留 `officialStateBucket`/`OFFICIAL_BUCKET_TO_ISLAND`/子会话官方桶聚合与 `paused`/终止阻碍/非终止阻碍优先于残留旧 `loop` 影子（R64-02 回归约束），同时有效 `retryPlan`（含宽限 1 小时）与 `failed`+有效 `continuationIntent`/过期/`delivery_unknown`/旧 `running@max`/d472 坏意图按 R57 判定且不提前被非终止阻碍吞掉；`readActiveUnstalledGoal(agent, now)` 与 `classifyState(agent, context?, now=Date.now())` 在官方 `attention/idle` 与 `done/idle` 两处活跃分支均传 `now`；`server/transitions.ts` 保留官方 `officialStateBucket` 子会话层并传第三参 `nowMs`。新增 `shared/session-workbench-goal-contract.generated.ts`/`tests/fixtures/session-workbench-goal-docs-v030.json`，`tests/sw-goal-fixture.mjs` 与契约测试并入；用当前 `SESSION_WORKBENCH_ROOT=C:\ai-work\r57` 的 `shared/goal` 重新运行 `sw-goal-fixture.mjs --update`，夹具仅 `contract.swRoot` 变为 `C:/ai-work/r57`（其余场景/契约与分支生成物逐字段一致），契约测试新增 2 条 R64×R57 合并优先级/时钟贯通用例，共 18 条；待 `4720af60` 合并最终工作台后按主控安排最后刷新 `--update` 再发版。
- `2026-12-23`（派单156 R57第三轮/R6，来自 `feat/r57-retry-plan` `7ef4158`，仅随新分支 `feat/r57-retry-plan-v0119` 保留，不合 dev/main 不发版）：岛 `readActiveUnstalledGoal` 接入生成契约的确认窗口/孤儿计划宽限；过期已确认意图、`delivery_unknown`、旧 `running@max` 均不再永久 running；`SessionTracker` 使用调用方采样时刻；生成器覆盖 16 个真实引擎场景+旧格式 running@max 兼容向量；契约测试覆盖 R57第三轮 R6 三条。
- `2026-12-23`（R57 灵动岛配套，来自 `feat/r57-retry-plan` `7ef4158`，基线原为 `b18abf1` / v0.1.18，本轮手工移植到 v0.1.19 官方桶骨架）：`readActiveUnstalledGoal` 增加可选 `now` 时钟并识别工作台 R57：paused/终止原因优先 null、有效 `retryPlan` 1小时宽限内 waiting/超过宽限 null、failed+有效 `continuationIntent` resuming；终止原因/重试模式/完整停止原因来自真实工作台 schema+decide 生成模块，不手抄。真实引擎生成场景新夹具，旧154-B真实夹具保留 `-v030.json` 基线。提交说明、测试与门禁结果见本轮汇报（证据 `artifacts/self-check-133/fix-154/evidence-168/r57-port-*`，不入 Git）。
- `2026-12-23`（派单 168 / R64，基线 `origin/dev` `b18abf1` / v0.1.18，新分支 `feat/official-state`，发版 v0.1.19）：`server/classify.ts` 删除自写权限/错误/运行/等待优先级，改调官方 `deriveAgentStateBucket` 并集中 `OFFICIAL_BUCKET_TO_ISLAND`；`waitingCount` 复用官方 `getAgentWaitingOn`；保留目标胶囊与同机子会话后置层（显式暂停/受阻/停摆优先于残留 loop）。`server/reporter.ts` fullList 经公开 `ref.refresh()` 补齐完整 `pendingPermissions/metadata`；收尾加固：已归档/已关闭不逐个读取，确认 refresh 返回空只跳过该会话，单会话瞬时失败按 `updatedAt` 取列表精简与已有快照较新者降级（`chooseFallbackSnapshot`），其余会话照常落库，唯一可取消退避补读链 `REFRESH_RETRY_DELAYS_MS=2s/5s/10s/30s` 成功后升级完整快照并停表，`stop()`/订阅 upsert·remove/后续成功对账取消，不新增常驻 interval；订阅断开期间回退对账用完整快照恢复并在退避到点自动重建；`relay-manager` 为远端主机创建的仍是同一 `createReporter`，同一判定/完整快照/容错路径。新增 `tests/r64-refresh-resilience.test.mjs` 15 条，在旧代码 b18abf1 临时树先跑红：14 红 1 绿（唯一绿为等待子会话显示运行中，属既有行为核对），新代码定向 15/15 绿；原 `r64-official-state.test.mjs` 6 条保留并绿。更新受官方语义影响的 classify/r42/fix73b 旧断言；同步三份共享母版（check-docs、check-host-compile、local-daemon-connection）。证据 `artifacts/self-check-133/fix-154/evidence-168/`（不入 Git）。
- `2026-12-23`（派单 154-B 发版前置，基线 dev `988d41f`，独立提交，仅推 dev 不发版不改版本号）：本机宿主已为 `0.22.3`，按 `check-host-compile` 依赖/宿主对齐要求，将 `package.json` 中既有 `@getpaseo/*` 精确升级——runtime `dependencies.@getpaseo/client`、`devDependencies.@getpaseo/plugin` 均 `0.22.2→0.22.3`；`package-lock.json` 同步 root pins、integrity/resolved 及传递 `@getpaseo/protocol`、`@getpaseo/relay` `0.22.3`。`paseo-plugin.json requirements.paseo` 保持 `>=0.22.2`，不改版本号/tag/main、不动 `scripts/` 母版、历史记录中的旧版本叙述保留。现时态 `OVERVIEW.md` 能力与边界 SDK pin 同步 `0.22.3` 并在 Unreleased 入档。实跑 `npm run typecheck` PASS；`npm run build:check` PASS：`[check-host-compile] PASS host=0.22.3 installedSdk=0.22.3 id=paseo-island-reporter clientBytes=0 serverBytes=4903614 compileMs=16428`。证据 `fix-154/evidence-b/reporter-sdk-0223-typecheck.log`、`reporter-sdk-0223-build-check.log`、`reporter-sdk-0223-{client,plugin}-install.log`。
- `2026-12-23`（派单 154-B，基线 dev `e3f6772` / v0.1.17，只改 paseo-island-reporter，先红后绿，仅推 dev 不发版不改版本号）：`server/classify.ts readActiveUnstalledGoal` 在保留旧 `loop` 规则不变的前提下同时识别新版事实：`paused===true`/存在 `obstruction`/lastTurn `failed|canceled` 且非 `interruptedBySwitch` 判已停返回 null，使带 finished 提醒的已暂停/已停目标立即释放 completed；lastTurn completed 且未停按是否已有续跑意图/切换资格映射 waiting/resuming，interruptedBySwitch 中断映射 resuming，继续拦截中间完成提醒；新鲜草稿与无 lastTurn 保持旧降级口径。新增 `tests/sw-goal-fixture.mjs` 直接运行待发版工作台真实 `GoalEngine` 输出九场景文档至 `tests/fixtures/session-workbench-goal-docs.json`；新增 `tests/session-workbench-goal-contract.test.mjs` 7 条（红基线 `fix-154/evidence-b/reporter-goal-red.log`：5 红 2 绿，旧实现 paused/stopped 永远 running、completed 新文档未识别；修复后 `reporter-goal-green1.log` 7/7 绿），运行期重生成夹具对照作跨仓字段漂移守卫；`fix73b`/`classify`/`transitions`+新测试定向 55/55、`npm run typecheck` 通过，完整门禁留 release.mjs。同步 REQ-11 与测试绑定；本仓无 CHANGELOG.md，按既有约定更新 OVERVIEW「Unreleased / 版本说明」及目标模式判定段落。
- `2026-12-23`（派单 146-A，RPT 小返工，基线 dev `773946f` / v0.1.17，只改 paseo-island-reporter，先红后绿，仅推 dev 不发版）：`server/log-hygiene.ts createSdkLogger` 的节流由“按级别共用连续计数”改为“级别 + 稳定消息键”独立计数（首条 + 每第 10 次）。有 `msg` 取归一后的稳定消息（共享脱敏路径/凭据/邮箱，UUID/时间折叠，不含 Error 正文/完整格式化行）；无 `msg` 只取错误名/错误码，不含 message 中的路径/时间/编号。键表默认上限 64（`maxKeys` 可注入），Map 插入序实现 LRU，每次命中续命、超限淘汰最久未用，淘汰后重现重新从首次计数。修复前红基线 `fix-146/red-baseline-146a.log` 5 例中 KEY1/3/4/5 失败（A 连报 3 次吞掉 B 首次、无键表上限、无 msg 的回退错误码新键被吞），修复后定向 14/14 全绿；同步 REQ-08 验收第 6 条与 5 条测试绑定，未改共享脱敏母版、未运行 sync-gates --apply。
- `2026-12-23`（派单 143-A，audit-142-z1 §3.4 RPT01 必修/RPT02 建议修复，基线 dev `a40f9ea` / v0.1.17，仅推 dev 不发版）：① RPT01——`server/daemon.ts connectLocalDaemon(signal)` 创建真实 lean client 后、`connect()` 前注册 `abort→client.close()`（已 abort 立即关闭抛 AbortError，成功后保留到连接 close 并移除、幂等）；`server/relay.ts connectRoutedDaemon(serverId,signal)` 在 `hosts.client()` 路由建立阶段接入停止信号：abort 立即 AbortError 拒绝、关闭 origin/local、迟到 routed API dispose，成功后 abort 接 routed.dispose()+local.close()，close 移除监听；`server/reporter.ts attemptConnect` 对 stop 导致的取消安静返回，不记失败日志不排 connectRetryTimer。真实 0.22.2 SDK 回归 `tests/audit-143a-rpt01.test.mjs` 4 例先红 0/4（旧代码 abort/stop 后 connect 与 relay routed 均 still-pending、pre-aborted 也仍挂起）后绿 4/4：回环端点接受即断，本机 abort 后 SDK 定时器集合清空、监听零残留、等待 2.6s 拨号数不增；relay 真实 origin 握手（connectedHosts）后 hosts.route.open.request 无响应，abort 后零残留 timer/零新连接；reporter stop 后 start 收尾且无失败日志噪声。② RPT02——`server/reporter.ts fullList()` 记录 `closedFirstListBlindWindow = !firstListSucceeded` 后再置 true，只有首次失败→成功的成功才允许在未确认令牌且无在途 POST 时 `flushImmediately()`；后续稳态 fullList 成功不再清预算。`tests/audit-143a-rpt02.test.mjs` 3 例先红 2（旧代码每轮 45s tick 立即多 POST、稳态 snapshot 重同步抢占预算）后绿 3/3：告警失败后预算严格 3s→8s→15s 各一次，耗尽后多轮 tick 零 POST/零 timer，再经心跳仅一次兜底；首次盲窗补发正向契约保持。既有 140-B RPT-R1/RPT-R2 断言未改动。
- `2026-12-22`（派单 140-B，基线 dev `f31c20d` / v0.1.17，仅推 dev 不发版、不改版本号、不打 tag）：① **RPT-R1 首拉盲窗令牌零等待（先红后绿）**——`server/reporter.ts` fullList 成功分支在 recompute 后补「未确认令牌且无在途 POST 即立即 flush」，根治首拉失败盲窗内消费的告警 transition 要等 60s 心跳才送达；单飞守卫保证不丢失/不重复在途快照，prunePendingAlerts 保证已查看/已恢复告警不补发，禁用组合零 POST、启用后送达。② **RPT-R2 relay 周期日志故障期去重（先红后绿）**——`server/relay-manager.ts` "settings not ready" 每故障期一条（恢复重置）、"Relay skip 本机" 每跳过 episode 一条（移除再加可再记），根治 O1 45s tick 双故障态 ~80 行/小时刷屏。新增 `tests/fix140b-rpt.test.mjs` 8 条用例（R1 核心 2 + 防护 4、R2 2）。先红后绿：旧代码 4 红（R1 核心 2 + R2 2）/4 绿 → 修后 targeted 8/8、全量 170/170 全绿。REQ-03 新增验收 4 补绑 6 条、REQ-08 新增验收 5 补绑 2 条；OVERVIEW Unreleased 与「上报」段同步。出口表核对：本仓 server-only 无 RPC/工具/UI 出口，日志错误源为固定文案连接错误/网络错误/HA URL，文件读取 fail-safe，无主目录泄漏面（依据见 fix-140b 报告）。证据见 `artifacts/self-check-133/fix-140b/`（不入 Git）。
- `2026-12-22`（派单 137-D，基线 dev `594300b` / v0.1.17，仅推 dev 不发版、不改版本号、不打 tag）：① **S3 因果措辞纠偏（叙述层，行为断言零削弱）**——`tests/reporter.test.mjs` G2-RPT-01 旗舰用例标题由「25 real flapping cycles」改为「25 synthetic worst-case flapping cycles」，并补注真实 SDK `owned.js:159-181` 正常路径 `subscribe()` 同步回放 snapshot（故「重建成功但无数据」正常路径不可达）与 `overflow` 分支（:163-172）不同步回放的真实边界，明确本仓替身只记录 observer、构造的是合成最坏时序；REQ-08 验收 3 与 OVERVIEW 同步把根治刷屏的因果准确表述为「失败节流 + 抖动防护」，并标注 134-A 重置判据返工在真实宿主正常路径行为中性、非刷屏根治因。② **O1 代报 server-id 迟现周期重读（先红后绿）**——`server/relay-manager.ts` 补齐与本机 G2-9 回退 tick 对称的周期重读（`FALLBACK_TICK_MS` 45s，身份缺失期间 arm、拿到即 clear、`stop()` 必清），根治「迟现 + 无设置变更 → 代报永久聋」；「Relay idle」提示改为每轮空闲只记一次，避免新周期 tick 造成 ~80 行/小时刷屏。新增 5 条用例（迟现恢复、迟现仍跳过本机、持续缺失不刷屏、stop 清理零泄漏、启动即在位不 arm）。③ **O2 `cappedDetail` 严格限长含标记（先红后绿）**——`server/log-hygiene.ts` 截断标记计入 `cap`，结果严格 `<= cap`（默认 200），对齐共享 `redactAndCapLog` 的 G1-14 capText parity；先脱敏后限长顺序不变，`cap <= 0` 返回空串。新增 `tests/log-hygiene.test.mjs` 6 条用例（默认 cap、边界族、恰好/低于 cap 不截断、跨界秘密不残留、与共享函数 parity、既有脱敏与节流锚）。先红后绿：旧代码 9 红（O2 5 + O1 4）/11 绿 → 修后 targeted 20/20 全绿。④ **C1 底线抬升**——`paseo-plugin.json` `requirements.paseo` `>=0.22.0` → `>=0.22.2`（手改，`sync-gates --apply` 不写清单），OVERVIEW 现时态底线同步。⑤ **母版对齐**——`sync-gates --apply` 同步 5 个门禁脚本 + release/release-selftest + 共享 `server/local-daemon-connection.ts`（137-M 的 S9 主目录脱敏与 JSON 引号键脱敏升级）+ `package.json paseoGates.sanitizers`。REQ-08 新增验收 4 并补绑 6 条，REQ-09 原始需求扩至代报侧、新增验收 2 并补绑 5 条。证据见 `artifacts/self-check-133/fix-137d/`（不入 Git）。
- `2026-12-22`：派单 134-A 精准返工（仅 `paseo-island-reporter`，仅推 dev 不发版）：根治 `G2-RPT-01` 重置判据缺陷——删除 `subscribeDirectory()` 建立成功末尾的 `resetSubErrorStreak()`，改为仅在订阅实际收到健康目录数据时重置（`snapshot` 回调已有 + `update` 回调收到有效 `upsert`/`remove` 时同步重置，与 `resubDelay = 5000` 同一健康判据）。原实现在真实抖动（error→重建成功→收到数据前再 error）下每轮误报 1 条 `recovered` 并归零，使日志从每轮 1 条放大为 2 条（2× 刷屏）。`tests/reporter.test.mjs` 将 G2-RPT-01 升级为 25 轮真实抖动最坏时序对抗（断言仅第 1/10/20 共 3 条 error、0 条误报 recovered，健康 snapshot 后恰好 1 条 `recovered after 25 error(s)`，再 error 才回 x1）并新增有效 upsert/remove 重置用例。先红后绿：ba78d3f 上 151 用例 148 绿 3 红（恰为 3 条 G2-RPT-01），修复后 151/151 全绿；G2-RPT-02/03 逻辑零改动。REQ-08 场景 3 与绑定、OVERVIEW Unreleased 措辞同步。红基线追加留证 `artifacts/self-check-133/fix-134a-rpt-cho/red-baseline.log`。
- `2026-12-22`：派单 134-A（audit-133-g2 §5 根治，仅推 dev 不发版）：先红后绿修复 `G2-RPT-01`（运行期订阅 error 回调引入与 `subEstablishFailures` 同构的 `subErrorFailures` 节流计数，首条+每第10；重置判据见同日精准返工条目——仅健康 snapshot/update 数据重置）、`G2-RPT-02`（`fullList()` 分页加代次与窗口增量记录，分页 await 期间 applyUpdate 变更记于窗口 map，refill 后按序回放覆盖，stop 清理窗口状态）、`G2-RPT-03`（实例级 `stopController`，`stop()` 立即 abort 在途 POST，`postJson` 经 `AbortSignal.any` 关联 stop 信号+15s 超时，stop 中止静默退出：不打日志/不排重试/不更新失败计数）。REQ-01/06/08 验收场景与绑定同步；`tests/reporter.test.mjs` 新增最坏时序回归。红基线留证 `artifacts/self-check-133/fix-134a-rpt-cho/red-baseline.log`（150 用例 146 绿 4 红，恰为新增用例）。OVERVIEW.md 版本说明顶部新增 Unreleased。
- `2026-12-21`：派单 123-R42（主会话活跃子会话状态聚合与陈旧完成态抑制，仅推 dev 不发版）：新增 REQ-10 与 `tests/r42-child-rollup.test.mjs`（10 条用例先红后绿）；`server/filter.ts` 新增 `resolveLocalParentId`（跨主机 `paseo.parent-server-id` 隔离），`server/classify.ts` 导出 `waitingCount` 并为 `classifyState` 增可选上下文参数维持严格 5 级优先级，`server/transitions.ts` 新增多层后代聚合（带环保护、排除 `closed`/`archived`/`background`/`error`/普通 `idle`）与 `suppressedFinishedAt` 陈旧完成态抑制，`server/reporter.ts` 传入 `serverId || undefined`。红基线留证 `artifacts/self-check-0222/fix-123-r42/red-baseline.log`。
- `2026-12-21`：派单 120-A（0.22.2 全量自检根治，仅推 dev 不发版）：先红后绿修复 `G1-RPT-01`（删除 `snapshot` 回调提前置位 `firstListSucceeded = true`）、`G1-RPT-02`（`fullList()` 成功分支对称重置 `listFailStreak` 并打恢复日志）、`G1-RPT-04`（重连重读 `paseo.pid` 与 `socket.terminate()` 句柄释放）；`G1-RPT-03` SDK（client/plugin）升至 `0.22.2`（`requirements.paseo` 保持 `>=0.22.0`）；同步清理 `G1-MASTER-04` 旧 `readLocalCredentialText`/`legacyLocalCredential`/`sockPath` 引用。红基线留证 `artifacts/self-check-0222/fix-120-a/red-baseline.log`。
- `2026-12-20`：派单 100-B（G1-09/G1-10，仅推 dev 不发版）。G1-09：server/daemon.ts 自有 lean 连接 opt-in projectless_workspaces（公开能力路径，真实 hello 捕获先红后绿），REQ-02 新增验收场景 2 与 3 条绑定；代报经 hosts.client 的上游边界在 OVERVIEW 如实注明。G1-10：server/reporter.ts 新增 firstListSucceeded 门控，启动期首拉失败时心跳/设置回调不发假 0 快照，REQ-05 新增验收场景 2 与 3 条绑定（含已知为空不门控的锚用例）；既有场景 7 用例按新契约改写（断言不削弱）。清单 requirements.paseo 升至 >=0.22.0；共享 local-daemon-connection.ts 经 sync-gates --apply 同步 G1-14 严格限长（标记计入上限）；门禁模板同步 check-log-sanitize process.write 覆盖与 release managed-install 强制。依据 artifacts/optimize-check-97/audit-98-g1.md §4 与 paseo-island/dispatch-100b-cho-reporter.md。
- `2026-12-20`：派单 76-B：对齐 Paseo SDK `0.22.1` 并移除 `0.22.0` 时期临时兼容依赖 `zod-aot`（上游 #14061 已内联 `CompiledSchema` 类型）；REQ-03 宿主契约版本叙述同步 `0.22.1`（metadata 契约行为不变，公司-pc 真实 0.22.1 宿主门禁全绿）。
- `2026-12-20`：派单 73-B 批注 2：取消 3s running→completed 确认防抖窗（不人为制造完成延迟），仅保留层 1 语义拦截；追加干净提交还原 `server/transitions.ts`/`server/reporter.ts`/既有单测至 b202d99 原样（严禁 force push），`tests/fix73b.test.mjs` 重写为仅层 1 零延迟回归（16 用例），REQ-03 验收与绑定同步更新。
- `2026-12-20`：派单 73-B：REQ-03 增补目标模式中间态不发完成通知与 3s 瞬态确认窗验收场景及 `tests/fix73b.test.mjs` 绑定；既有 transitions/reporter 直测 running→completed 用例按 3s 契约推进假时钟（断言不弱化，详见 fix-73B 报告）。OVERVIEW.md 版本说明顶部新增裸 `### Unreleased` 条目。
- `2026-12-20`：派单 65-B（R2-G2 统一根治）：REQ-04 补 settings.read 失败降级验收与绑定（R2-G2-03）；REQ-08 补 relay-manager/entry 日志收敛验收与绑定（R2-G2-04），抽取 server/log-hygiene.ts 为本仓单一权威脱敏函数。OVERVIEW.md 版本说明新增 Unreleased 与 v0.1.12 条目。
- `2026-12-20`：依 R20/派单 51-B 首次建立本档案；REQ-01…05 为历史需求忠实还原（待用户核对），REQ-06 源自派单 31A，REQ-07…09 绑定 51-B 修复（commit 75373f7，dev）。
