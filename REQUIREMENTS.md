# 灵动岛状态上报 — 原始需求档案

- 插件 ID：`paseo-island-reporter`
- 最后更新：`2026-12-23`（派单 168 / R64：会话基础状态统一改用 `@getpaseo/protocol/agent-state-bucket` 的官方 `deriveAgentStateBucket`，灵动岛仅保留目标胶囊、同机子会话聚合、告警/去重/显示时长等后置层；目录对账经公开 `ref.refresh()` 取含 `waitingOn`/`pendingPermissions` 的完整快照，不轮询；收尾补齐单会话 refresh 瞬时失败降级与可取消退避补读、已删除/归档/关闭处理、订阅断开自动重建与代报同路径回归）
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
  4. **停止信号贯穿连接建立全程（RPT01，派单 143-A / audit-142-z1 §3.4 必修，既有）**：真实 `@getpaseo/client` 0.22.2 在 `reconnect.enabled` 下首次 `connect()` 遇到传输错误/握手超时只调度内建退避重连、不 reject；`stop()` 时 reporter 尚未持有 daemon 句柄。本机 `connectLocalDaemon(signal)` 在创建 lean client 后、`await connect()` 之前就注册 abort→`client.close()`，已 abort 的 signal 立即 close 并抛 AbortError，成功连接后监听保留到连接 `close()` 移除且 close 幂等；`client.close()` 拒绝 pending connect 并清除 reconnectTimeout/连接尝试定时器，随后零拨号、零残留 timer。relay 代报 `connectRoutedDaemon(serverId, signal)` 同样在 origin 连接/路由建立阶段接入停止信号：`hosts.client()` 等待路由打开期间 abort 立即以 AbortError 拒绝、关闭 origin/local、迟到的 routed API 被 dispose，成功后 abort 接到 routed.dispose()+local.close()，结束后移除监听。`createReporter.attemptConnect` 在 stop 取消时安静收尾（不记 Daemon connect failed、不排自有 connectRetryTimer）；非 stop 失败仍按 2s/5s/10s/30s 重试。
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
  6. **SDK logger 注入与按稳定消息键节流（RPT03 返工，派单 144-A / 146-A）**：`server/daemon.ts connectLocalDaemon` 为自有真实 lean client 注入 `createSdkLogger()`，所有接受级别经共享脱敏的 `cappedDetail`（≤200、无路径/凭据/邮箱、保留原因），debug 保持 no-op。派单 146-A 起 `info/warn/error` 不再按级别共用一条连续计数，而是按「级别 + 稳定消息键」各自首条+每第 10 次计数：有非空 `msg` 取归一后的 msg（空白折叠；绝对路径/凭据/邮箱先经共享脱敏，UUID/时间折叠，不使用错误 message/stack/完整格式化行）；无 msg 时取错误名 + 错误码（支持 `Error` 与 SDK `{err|error|cause}` 包装，缺省 `Error:no-code`），绝不含错误正文里的路径、时间、编号等易变内容。键表默认上限 `SDK_LOGGER_MAX_KEYS=64`（`maxKeys` 可注入 ≥1），Map 插入序实现 LRU：每次命中（含被节流吞掉的调用）续命，新键超限淘汰最久未用项，被淘汰键再次出现从首次重新计数，表大小绝不无限增长。同消息 100 次恰在 1/10/20/…/100 输出 11 条；A 连续 3 次后 B 首次必输出，不同级别同消息各计。`relay.ts hosts.client()` 子连接无公开 logger 注入点仍属上游边界，未改 SDK。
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

### REQ-11：与会话工作台新旧目标事实的跨插件契约（派单 154-B）
- 状态：`active`
- 来源：主控新查出（2026-12-23，派单 154-B）；`session-workbench` 派单143-B 起不再写 `loop`，改存 `paused/obstruction/lastTurn`，reporter `readActiveUnstalledGoal` 只认旧 `loop.state==="stalled"`，导致新版已暂停/已停且带 finished 提醒的目标被一直拦截成“运行中”，不释放 completed 告警。
- 原始需求：灵动岛必须同时正确理解旧版（≤v0.2.1，只有 `loop`）与新版（待发，无 `loop`）会话工作台目标文档；三台主机滚动升级期新旧共存，互不误判；两仓字段契约由真实工作台引擎产出夹具与测试锁定，防再次漂移。
- 验收场景与真实宿主契约：
  1. 旧格式 `loop` 规则保持不变：`stalled`（任一旧原因）＝已停释放 `completed`；`running/waiting/resuming` 原样返回 `{loopState}` 且活跃；缺失/未知 loop 仍返回 `{loopState:null}`。
  2. 新格式无 loop：`paused===true`、存在（非空）`obstruction`、或 `lastTurn.outcome` 为 `failed/canceled` 且 `interruptedBySwitch!==true`，一律视为已停：`readActiveUnstalledGoal` 返回 `null`，`idle+requiresAttention(finished)` 立即归类 `completed`（0 延迟释放转换），无提醒的 idle 不占活跃。
  3. 新格式活跃未停：`lastTurn.outcome==="completed"` 等同旧 waiting/resuming——尚无待确认续跑意图返回 `{loopState:"waiting"}`，已写 `continuationIntent`/`switchRelay` 返回 `{loopState:"resuming"}`；`lastTurn` 为 failed/canceled 且 `interruptedBySwitch===true`（切号中断待落定接力）返回 `{loopState:"resuming"}`；两者 `idle+finished` 均保持 `running` 并吞掉中间完成提醒、不产生 transition。新鲜草稿无 `lastTurn`/停止事实仍为 `{loopState:null}`，有 finished 提醒活跃、无提醒不占岛。
  4. `waiting`/`error` 告警优先级始终高于目标模式抑制，不变。
  5. 测试样例不得手写猜字段：`tests/fixtures/session-workbench-goal-docs.json` 由 `tests/sw-goal-fixture.mjs` 直接 import 待发版 `session-workbench` 的 `GoalEngine` 并经 `set/onTurnBefore/onTurnAfter/pause` 真实写入 metadata；覆盖新鲜草稿、lastTurn completed（尚无意图/已有续跑意图）、paused、user_stopped canceled、turn_failed、quota_wait、interruptedBySwitch canceled/failed 九种真实输出。
  6. 防两仓漂移：`tests/session-workbench-goal-contract.test.mjs` 运行期重新调用当前 `session-workbench` 引擎生成同样场景，与已提交夹具 `deepEqual`；任何字段/取值/映射语义变化即红，必须同步更新 reporter 契约，不可只改夹具凑绿。
- 验证级别：`auto`
- 自动化验证：
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 跨仓漂移守卫：待发版 session-workbench 引擎当前真实输出与已提交夹具深度相等`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 新文档 paused/obstruction/lastTurn canceled/failed 均按已停释放 finished，不再永远显示运行中`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B lastTurn failed/canceled 且非 interruptedBySwitch 即使阻碍字段暂缺也按已停（由引擎产出文档派生隔离验证）`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 新文档 lastTurn completed 且未停止等同旧 waiting/resuming：保持活跃并吞掉中间 finished 完成提醒`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B interruptedBySwitch=true 的 canceled/failed 不视为已停，切换接力期间仍活跃`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 旧格式 loop 规则保持不变（三台主机滚动升级期同时支持新旧文档）`
  - `tests/session-workbench-goal-contract.test.mjs` :: `154-B 转换追踪：新文档从 running 到 paused/stopped finished 立即完成，completed+接力保持 running`

### REQ-12：灵动岛基础状态统一采用 Paseo 官方 deriveAgentStateBucket（派单 168 / R64）
- 状态：`active`
- 来源：主控派单 168（2026-12-23，独立于续跑重构；基线 `origin/dev` v0.1.18）。
- 原始需求：会话基础状态与页签、侧边栏一致，只从 `@getpaseo/protocol/agent-state-bucket`（锁 `0.22.3`）的 `deriveAgentStateBucket` 得出；删除自写优先级，灵动岛仅在官方桶之后做自己的显示适配。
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

## 非目标与显式取舍

- 不单独发 `/api/events/paseo_island_transition`：告警令牌随快照单请求原子送达，避免跨 HA 去抖窗口连推两次。
- server-only，无客户端 UI；不修改宿主程序文件。
- 部署取舍：cage 不装/不启用 reporter，由公司-pc 代报（relayHosts），保证同一传感器单一写入方（用户确认）。
- 不伪造数值余量；快照仅状态与计数。

## 需求变更记录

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
