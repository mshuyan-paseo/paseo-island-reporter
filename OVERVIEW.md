# 灵动岛状态上报

把本机 Paseo 主会话的实时状态上报到 Home Assistant，供 iPhone 灵动岛汇总显示。插件只观察主会话；跨主机汇总、显示拼装与推送全部由 Home Assistant 侧完成。可选地，插件可经本机守护进程的主机路由代其他主机上报（relayHosts），写入被代报主机原有的传感器，供其网络出口受限时代为送达 HA。

## 工作方式

- 通过官方 `agents.list({ subscribe: {} })` 目录订阅监听本机代理更新；断线重连后按全量快照对账，订阅出错时回退到周期巡检并带退避重建订阅。本机自有 lean 连接已 opt-in `projectless_workspaces` 能力（0.22.0 起落地、按客户端能力门控）：未来无项目工作区的主会话同样计入快照与告警，projectless 子会话仍按 parent 信号排除；全部读取走同一 opted-in 连接，无观察/读取不对称。
- 代报（relayHosts）：为每台配置的主机创建一个独立上报实例，经官方 `hosts.client(serverId)`（本机守护进程 openHostRoute 路由）连接目标主机目录，写入 `sensor.paseo_island_<目标主机 slug>`；haUrl/haToken/enabled 沿用本机设置，hostLabel 用配置里的显示名。路由获取失败与本机连接失败走同一套 2s/5s/10s/30s 有界退避重连，期间不向 HA 写入任何状态；路由建立后断开由 SDK 路由传输自动重开路由恢复，恢复前心跳只重发最近一次已知会话数，绝不误报 0。设置变更即时增删实例（显示名变化重启对应实例）；本机 serverId 不会被代报（同一传感器单一写入方）。
- 主会话判定：快照父字段 `parentAgentId` 为空，且 labels 中既无 `paseo.parent-agent-id` 也无 `paseo.parent-server-id`（任一信号存在即为子会话，含父会话在别的主机的跨主机子会话），且非 background、未归档、非 closed。子会话本身不独立计入快照与计数，但同机未归档、非关闭、非 background 的活跃子会话（含多层后代）会将状态聚合到其本地主会话祖先。
- 状态判定（R64，派单 168）：会话**基础状态**只调用 `@getpaseo/protocol/agent-state-bucket`（锁 0.22.4）官方 `deriveAgentStateBucket`，客户端不再自写优先级。官方输入为完整快照的 `status`、`pendingPermissions`（数量）、`requiresAttention`、`attentionReason`、`waitingOn`（缺省回退 `backgroundWork.runningCount/count`）。官方优先级 needs_input（待审批，优先于一切）> failed（仅 `requiresAttention=true && attentionReason="error"` 的未读错误）> running（仅 `status="running"`）> waiting（`waitingOn>0`/后台运行计数）> attention（其余 requiresAttention）> done（已读/完成已清/idle/initializing/closed/error 已读）。官方桶到灵动岛基础显示集中于 `OFFICIAL_BUCKET_TO_ISLAND`：needs_input→waiting、failed→error、running→running、waiting→running（灵动岛无独立等待类别）、attention→completed、done→不上岛。之后才应用灵动岛特有的目标胶囊 suppression、本机非后台子会话聚合（按子会话官方桶 needs_input 为等待审批，running/waiting/initializing 为活动；父自身 needs_input/failed 不被覆盖）与告警去重/显示时长。
- 目标模式判定（派单 73-B / 154-B / R64 / R57）：读取 `metadata["session-workbench-goal"]`（畸形/缺失安全降级）。官方基础桶之后，活跃未停目标把中间 `attention`（idle+requiresAttention，通常 reason=finished）拦截为 running，活跃循环且已完成已读的 idle 保持 running 占位，新鲜草稿不占岛。`paused===true` 最高优先；工作台生成契约的终止停止原因（user_stopped/no_progress/unrecoverable/too_frequent/retry_exhausted）与 `delivery_unknown` 也立即释放；上述停止事实以及任何非终止 `obstruction`、非切换中断的 `lastTurn.outcome=failed|canceled` 均优先于残留旧 `loop` 影子（不能因 `loop.state="running"` 一直显示运行中），立即释放 completed。R57 有界重试：schema 有效的持久 `retryPlan` 在 `at+1小时宽限` 内（即使上一回合 failed 或存在非终止阻碍）保持 waiting；`lastTurn=failed` 且带有效 `continuationIntent`（重试已授权/已受理）保持 resuming；已确认意图超过工作台 30 秒确认窗口、d472 无正文编号坏意图、旧 `loop` 的 `running` 达到 `maxContinuations` 上限均与工作台 unknown 对齐释放为已停，不再永久显示运行中。`classifyState(agent, context?, now?)` 的 `now` 在两处官方活跃分支（attention/done 的 idle）都传给 `readActiveUnstalledGoal`，`SessionTracker.reconcile(..., nowMs)` 以同一采样时刻调用，避免两端窗口边界漂移。官方 needs_input/failed 仍压过目标层；普通已完成展示时长、退场、去重限流不变。
- 待确认卡片最高优先级与到期自动退场（R50，派单 187，Unreleased 待发版）：读取唯一权威键 `agent.metadata["session-workbench-choices"]`（常量 `SESSION_WORKBENCH_CHOICES_METADATA_KEY`，共享自 session-workbench 派单 184）。防御性只读纯函数 `summarizePendingChoices(rawMetadataValue, now)` 仅统计文档非归档（`archivedAt == null`）、`cards` 为对象且满足 `submission == null && resolved == null && Number.isFinite(expiresAt) && expiresAt > now` 的卡片，返回 `{ count, earliestExpiresAt }`；`hasPendingUserChoices(agent, now)` 仅对 `isMainSession(agent)` 顶层主会话生效（子会话、background、归档、closed 一律 false，损坏/缺字段/异常输入零崩溃降级为零）。`classifyState` 在官方桶之前优先检查该函数：为真立即归类 `"waiting"`（压过 running、waitingOn > 0、目标模式绿灯、error、completed，与官方 needs_input 同级并走既有等待告警 transition）；为假（用户提交含 `sendFailed: true`、Agent 以 withdrawn/answered_in_chat/superseded 撤回或标已解决、`expiresAt <= now` 过期、归档、无键/损坏）完全回退 v0.1.20 原分类。子会话的 choices 元数据不聚合给父会话，既有本机子会话 `pendingPermissions` 聚合保留。`server/reporter.ts` 为本机与每个 relayHosts 代报实例维护同一个实例级单一定时器：每次重算扫描当前 `agents` 顶层主会话的最早卡片到期时刻，刷新 `choicesExpiryTimer`；剩余时间超过 32 位有界分片上限 `CHOICES_EXPIRY_MAX_DELAY_MS = 2147483647` 时按上限分段重排，到期（或无新事件的分片到点）自动 `recompute(true)`，状态变化立即快照上报退出橙色（无需等待新的 `agent_update`）；提交、撤回、归档、移除、重算或 `start()`/`stop()` 时清除/重排，停止后零回调零迟到写入。代报实例经 `agents.list` 完整快照读取远端 `metadata`，同一代码路径天然支持。
- 上报：普通状态变化去抖约 1 秒后 POST 快照到 `{haUrl}/api/states/sensor.paseo_island_<hostSlug>`（state 为活跃会话数，attributes 含 server_id、host_label、updated_at、alert_token 与各会话 id/title/state/since），另每 60 秒心跳重发。会话进入待确认/出错/已完成时立即取消待发去抖，通过单次快照 POST 在 `attributes.alert_token` 中原子携带告警令牌（不再单独发送 `/api/events/paseo_island_transition` 转换事件），HA 侧按令牌去重，一次 HTTP 请求即送达告警，根治两次请求跨越 1.5s 去抖窗口连推 2 次。单飞防乱序：同一时刻至多一个快照 POST 在途，在途期间的新变化或新告警只标记 dirty，待当前 POST 完成后立即补发最新快照，绝不后发先至覆盖，且旧成功不会清掉在途期间排入的新未确认令牌。告警快照失败后按 3s/8s/15s 快速退避重试（每次重试都重新构造最新快照并携带当前 alert_token），3 次仍失败则交由 60 秒心跳兜底；退避等待期间若该会话已被查看（idle）或恢复 running，alert_token 自动回退为最近已确认令牌（空串或前一已确认令牌），绝不迟到误震动；均不做无限重试。启动连接失败按 2s/5s/10s/30s 有界退避重连直至成功或停止，fullList RPC 异常仅记录不含敏感信息的日志、不产生未捕获拒绝也不阻断心跳与订阅重建。启动期首次 fullList 未完成时，心跳与设置回调不发送快照（区分「尚无已知数」与「已知为空」，绝不发假 0，HA 保留上一运行期值）；仅在 fullList() 完成全量分页并写入 `agents` 后才恢复正常上报（`snapshot` 回调不提前放行）。插件启动后的首个快照不补发历史转换（alert_token 为空）。启动首拉失败的盲窗内，订阅更新消费的告警转换虽被门控静默，其未确认令牌会在首次 fullList 成功后立即随一次快照补发（派单 140-B RPT-R1，不再等 60s 心跳）；已查看/已恢复的告警令牌已回退、绝不补发，在途快照单飞守卫保证不丢失不重复，拉取成功时上报仍未启用则零 POST、启用后首个快照携带该令牌。R64（派单 168）：fullList 对每个未归档/未关闭条目经公开 `PaseoAgentHandle.refresh()` 读取完整快照；单个会话确认已不存在（refresh 返回空）只跳过该会话；已归档/已关闭条目不必逐个读取；单个 refresh 瞬时失败仅降级该会话（取列表精简项与已有缓存快照中 `updatedAt` 较新者，时间相同/缺失时优先完整快照），其余会话照常落库；降级会话由唯一的可取消退避补读链按 2s/5s/10s/30s（末值封顶）经同一公开接口重读，成功后升级为完整快照并停表，`stop()`、订阅完整 upsert/remove、后续 fullList 读取成功或确认已删除即取消；只有失败期间才存在一次性 timeout，不新增常驻轮询间隔，单个失败绝不拖垮整机快照。hostSlug 由 serverId 规范化为小写 [a-z0-9_]。

## 设置

在 Paseo「设置 → 插件 → 灵动岛状态上报」中配置：

- enabled：总开关，默认开启。
- haUrl：Home Assistant 外部地址（例如 `https://60.205.221.217:7446`）。
- haToken：Home Assistant 长期访问令牌（敏感，仅保存在 daemon 主机的插件设置中）。
- hostLabel：主机显示名，留空时取主机名。
- relayHosts：代报主机列表，格式 `serverId=显示名`，逗号分隔，默认空（仅本机上报）。显示名缺省时取 serverId。被代报主机自身应关闭上报（enabled=false），保证同一传感器只有一个写入方；关闭/停止/卸载均不向 HA 写入任何状态，不会覆盖其他写入方的结果。

设置保存在 daemon 主机，由桌面端与手机共享，保存后即时生效。

## 能力与边界

- 只读官方代理目录与快照字段；不读取 daemon 私有会话文件，不通过 execCommand 调 CLI 取数（仅只读 `server-id` 用于实体命名，与 question-push 同一先例）。
- 只上报主会话；本机与跨主机子会话绝不独立计数（代报实例同样按目标主机的会话字段判定，并通过 `resolveLocalParentId` 传入 `serverId || undefined` 仅聚合目标主机自身的活跃/待确认后代子会话，避免跨主机 ID 冲突误拉起）。快照 attributes 携带 `reporter`（写入方主机的 serverId），用于核验同一传感器只有一个写入方；HA 侧模板与自动化对属性均为宽松读取，新增属性不影响既有汇总。
- HTTP 失败仅记录不含令牌的日志；快照按 3s/8s/15s 快速退避重试（始终重算最新快照并携带当前 alert_token），超过后交由下一次变化或 60 秒心跳自然重发，不做无限重试；stop() 立即中止在途快照 POST，停止后零迟到写入；告警令牌随快照单次原子送达，重试期间会话已查看/恢复则自动回退已确认令牌防误震；启动连接失败按 2s/5s/10s/30s 有界退避重连，fullList 异常仅记日志、不阻断心跳与订阅重建。派单 143-A：RPT01 连接建立阶段（含 relay 路由等待）即把 stop 信号接到真实 SDK `client.close()`/routed dispose，取消后清除内建重连定时器、无残留拨号且移除监听；RPT02 盲窗补发只在首次 fullList 由失败转成功触发一次，稳态成功不重置 3s/8s/15s 重试预算。
- projectless 上游边界：本机自有 lean 连接已 opt-in `projectless_workspaces`；代报（relayHosts）实例经官方 `hosts.client(serverId)` 路由，远端连接的能力声明由宿主控制（当前仅 archiveWarnings），远端主机的 projectless 会话对代报仍不可见——属上游边界，不自建第二客户端绕行。
- 支持 Paseo `>=0.22.2`（舰队统一底线，派单 137-D 抬升；清单 `requirements.paseo` 保持 `>=0.22.2`），server-only，无客户端 UI，不修改宿主程序文件。当前 SDK 精确对齐本机宿主 `0.22.4`：runtime `dependencies.@getpaseo/client`、`dependencies.@getpaseo/protocol` 与 `devDependencies.@getpaseo/plugin` 均为 `0.22.4`，`package-lock.json` 同步将传递 `@getpaseo/relay` 对齐 `0.22.4`（历史记录中的旧版本号保留不改）。

## 版本说明

### v0.1.21（2026-12-24）

- **R50 待确认卡片最高优先级 `waiting` 与到期自动退场（派单 187，仅功能分支 `feat/r50-pending-choices-island`，基线 `origin/main` v0.1.20 `0db7356`；插件版本保持 `0.1.20`、SDK 保持 `0.22.4`，待主控审 diff 后授权发版 `v0.1.21`）**：
  - 新增 `server/pending-choices.ts`：唯一元数据键常量 `SESSION_WORKBENCH_CHOICES_METADATA_KEY = "session-workbench-choices"`，防御性只读纯函数 `summarizePendingChoices(rawMetadataValue, now)` / `pendingChoicesSummary(agent, now)` / `hasPendingUserChoices(agent, now)`。仅统计顶层主会话（`isMainSession`）且 `doc.archivedAt == null`、`doc.cards` 为对象中 `submission == null && resolved == null && typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > now` 的卡片，返回 `{ count, earliestExpiresAt }`；畸形/缺字段/异常 getter 零崩溃降级为零；归档、closed、background、子会话（`parentAgentId` / `paseo.parent-agent-id` / `paseo.parent-server-id`）一律不计。
  - `server/classify.ts`：`classifyState(agent, context?, now?)` 最前优先检查 `hasPendingUserChoices(agent, now)`，为真直接 `"waiting"`（压过 running、waitingOn>0、目标模式绿灯、unread error、completed，与官方 needs_input 同级最高优先，经既有 transition 驱动 waiting 告警）；为假完全回退 v0.1.20 原逻辑（用户提交含 `sendFailed: true`、Agent 撤回/标已解决 `withdrawn`/`answered_in_chat`/`superseded`、`expiresAt <= now` 过期、归档、畸形元数据均立即退场）。同时从 `classify.ts` 再导出契约常量与纯函数。子会话 choices 不聚合提升父会话，既有 `pendingPermissions` 聚合不变。
  - `server/reporter.ts`：`createReporter` 新增实例级单一定时器 `choicesExpiryTimer`（`earliestPendingChoicesExpiry` / `scheduleChoicesExpiry` / `clearChoicesExpiryTimer`），每次 `recompute` 扫描当前 `agents` 顶层主会话最早卡片到期时刻并设置/刷新；单次延迟受 `CHOICES_EXPIRY_MAX_DELAY_MS = 2147483647` 有界分片约束（超长 TTL 分段重算续排，不溢出 32 位 `setTimeout`）；到期回调即使没有任何新 `agent_update` 也 `recompute(true)`，状态变化立即快照上报退出 `"waiting"`（仍待确认的分片只续排不误报）；提交/撤回/归档/移除后自动清除或重排；`start()`/`stop()` 清理，停止后零回调零迟到写入。`relayHosts` 每个代报实例复用同一 `createReporter`，经 `agents.list` 完整快照读取远端 `metadata`，同样识别并到期退场。`filter.ts`/`transitions.ts`/`relay-manager.ts`/`index.server.ts` 零改动。
  - 测试（先红后绿）：新增 `tests/r50-pending-choices.test.mjs`（17 条：契约导出、汇总/边界/防御畸形、主会话判定、idle/done·running·waitingOn>0·error·completed·目标模式活跃均 waiting、多卡部分提交仍 waiting、全部提交含 sendFailed 恢复、三种 resolved 撤回恢复、过期/非有限/`expiresAt <= now`、归档 doc/closed/archived 会话、畸形元数据回退、三种子会话信号不上岛不污染、子会话 choices 不抬父而 pendingPermissions 聚合保留）与 `tests/r50-expiry-timer.test.mjs`（9 条：立即 waiting 告警快照、部分/全部提交快照、resolved/archived 退出、单一定时器跟踪最早卡并随提交/撤回/移除重排、超 32 位上限分段、真实定时器无新事件自动重算并上报退出 waiting、真实定时器 stop/dispose 清空全部句柄零泄漏零迟到上报、relayHosts 远端待确认上报目标 sensor 并到期自动恢复、远端带 choices 子会话不进入快照）。旧 v0.1.20 代码红基线 `artifacts/self-check-133/fix-187/red-r50-island.log` 24 红 2 绿（唯二绿为纯负向防御守卫）；修复后定向 26/26 全绿。全套门禁（`typecheck`/`build:check`/`check-host-compile --managed-install`/完整 `npm test`/`check-requirements`/`check-docs`/`check-log-sanitize`/`check-ui-contract`/`release-selftest`）经 `suite-lock.mjs` 零绕过，证据 `artifacts/self-check-133/fix-187/gates-r50-island.log`（不入 Git）。REQ-14 与全部 26 条测试绑定已入档。

### v0.1.20（2026-12-24）

- **v0.1.20：R57 目标续跑/重试计划配套（配套 `session-workbench v0.4.0` 正式版 `744313a`，SDK 精确对齐 Paseo `0.22.4`）**：以 R64 官方状态桶（`deriveAgentStateBucket`/`officialStateBucket`/`OFFICIAL_BUCKET_TO_ISLAND`）为骨架手工并入 `feat/r57-retry-plan`（`7ef4158`）的目标数据判定，保留 v0.1.19 全部 R64 行为（官方桶优先级、目标胶囊 `paused`/终止阻碍优先于旧 `loop` 影子、单会话 refresh 降级/可取消退避补读、完整快照与代报路径、`deriveAgentStateBucket` 子会话聚合）。
  - **R57 目标判定增值**：工作台持久 `retryPlan`（临时/quota 重置/限额未知，最长可数小时）在 `at + 1小时` 宽限内即使 `lastTurn=failed` 且仍有非终止 `obstruction` 也保持 `waiting`→灵动岛“运行中”，不误报已停/完成；`lastTurn=failed` 但已有有效 `continuationIntent`（重试已发出/已受理）保持 `resuming`→“运行中”，清零重试不被上一回合 failed 误停。终止停止原因（来自真实 schema+`decide()` 生成的 `shared/session-workbench-goal-contract.generated.ts`，不手抄）、`paused`、`delivery_unknown` 与所有非终止阻碍仍压过旧 `loop` 影子并立即释放完成提醒；过期超过 1 小时的孤儿 `retryPlan`、超过 30 秒确认窗口的已确认意图、d472 有 `messageId` 无正文的坏意图、旧 `loop` `running` 已用尽 `maxContinuations` 均与工作台 `unknown` 对齐释放为已停，避免永久 running。`classifyState(..., now?)` 两处官方活跃分支都传 `now`，`server/transitions.ts` 保留官方 `officialStateBucket` 子会话聚合并以第三参传入 `nowMs`。
  - **官方桶优先不变**：`needs_input`/`failed` 仍直接返回；未读错误+有效 retryPlan 仍显示“出错”，待审批仍显示“待确认”；已读 error 属官方 done，不会因 retryPlan 复活。文本/图标/HA 模板未改；对不含 R57 目标字段的普通会话保持 v0.1.19 官方桶显示。
  - **跨仓契约（正式版夹具）**：并入 `tests/sw-goal-fixture.mjs`、`tests/session-workbench-goal-contract.test.mjs`、`tests/fixtures/session-workbench-goal-docs.json`（16 个真实引擎场景+1 旧格式 `running@max` 兼容向量）、`tests/fixtures/session-workbench-goal-docs-v030.json` 与生成契约模块。生成器 `resolveWorkbenchRevision(swRoot)` 动态读取被验证工作树真实 HEAD 到 `producer`/`contract.source`/各场景与兼容向量 `provenance`/生成契约模块 `source`，跨仓守卫运行期按同一真实工作树重生成并逐字/深度比对。发版前以 `SESSION_WORKBENCH_ROOT=C:\ai-work\r57` 的正式 `v0.4.0` 提交 **`744313a`** 先比对再 `--update`：原始差异仅 19 处提交标签（`producer` 1、`contract.source` 1、16 个场景 `provenance`、兼容向量 `provenance` 1），归一化后 **0 叶子差异**；16 场景、1 兼容向量、`stopReasons`/`terminalStopReasons`/`retryModes`/`confirmationWindowMs`/`retryPlanStaleGraceMs`/`decisionByReason` 与生成契约判定值相对 `974973d` 零变化，来源标注统一为 `paseo-session-workbench 744313a …`。新增 2 条 R64×R57 合并优先级/时钟贯通测试，契约测试共 18 条。
  - **SDK 对齐 Paseo 0.22.4**：四台主机均已升级 Paseo 0.22.4；runtime `dependencies.@getpaseo/client`、`@getpaseo/protocol` 与 dev `devDependencies.@getpaseo/plugin` 精确为 **`0.22.4`**，`package-lock.json` 同步将传递 `@getpaseo/relay` 对齐 `0.22.4`（`resolved`/`integrity`/依赖/peer 一致）；`paseo-plugin.json` 的 `requirements.paseo` 保持 `>=0.22.2`，历史版本说明中的旧版本号保留。本版插件自身版本升级为 `0.1.20`（实际版本元数据由仓库既有 `scripts/release.mjs 0.1.20` 在全套门禁通过后生成）。
  - **发布说明**：本版为灵动岛配套 `session-workbench v0.4.0` 的 R57 目标续跑/重试计划状态契约与 Paseo 0.22.4 SDK 对齐；仅升级插件包本身，不在发版流程中安装到任何主机，四机同步滚动上线由主控统一协调；完整门禁/发布证据记录于 Git 外 `artifacts/self-check-133/fix-154/evidence-168/release-v0120.log`。

### v0.1.19（2026-12-23）
- **R64（派单 168）**：灵动岛基础状态统一改用 Paseo 官方 `@getpaseo/protocol/agent-state-bucket` 的 `deriveAgentStateBucket`，与 Paseo 页签/侧边栏使用同一判定；官方优先级 needs_input（待审批）> failed（仅未读 error）> running > waiting（`waitingOn>0` 或后台工作计数）> attention > done，映射集中在 `OFFICIAL_BUCKET_TO_ISLAND`。仅保留灵动岛特有的目标胶囊、同机子会话聚合、告警令牌/去重/限流与显示时长；用户看到的文字与图标枚举不变。
  - **用户可见变化（均为修正/官方对齐）**：① 已读错误（`status="error"` 但 `requiresAttention` 已清）不再显示“出错”，按官方 done 退出灵动岛；仅未读 error（`requiresAttention=true && attentionReason="error"`）显示“出错”。若 error 生命周期的提醒原因为 finished 且仍未读，按官方 attention 显示“已完成”。② `initializing` 初始化中按官方 done 不上岛，不再自行当作“运行中”（带未读完成提醒时按官方 attention 显示“已完成”）。③ 等待子会话/后台工作（官方 waiting 桶，`waitingOn>0`）继续映射“运行中”，显示不变；同机活跃子会话仍把运行中/等待中的父会话聚合为“运行中”，本机待审批子会话仍把父会话抬为“待确认”。④ 目标文档同时存在 `paused:true`/`obstruction`/停摆事实与残留旧 `loop.state="running"` 时，显式停止事实优先，立即释放“已完成”，不再被旧 loop 字段一直压成“运行中”；活跃未停目标仍拦截中间完成并保持运行中。⑤ 其他官方对齐：`requiresAttention=true` 且原因非 finished（如 `null`）现在按 attention 显示“已完成”（旧实现不上岛）；`attentionReason="permission"` 即使 `requiresAttention=false` 也按 needs_input 显示“待确认”（旧实现不上岛）；已读 error 但仍在等待后台工作时按官方 waiting 显示“运行中”而非“出错”。文本/图标仍只用既有 `waiting/error/completed/running` 四态，HA 侧模板无需改动。
  - **完整快照与容错收尾**：fullList 经公开 `PaseoAgentHandle.refresh()` 读取含 `waitingOn`/`pendingPermissions`/`metadata` 的完整快照，不新增常驻轮询；已归档/已关闭会话不逐个读取，确认已删除（refresh 返回空）只跳过该会话；单个 refresh 瞬时失败不再导致整机 fullList 整体失败或静默丢会话——失败会话先取列表精简项/已有缓存中较新者交给官方函数，其余会话照常更新，随后由可取消的退避补读链（2s/5s/10s/30s 封顶）升级为完整快照，成功后停表；`stop()`、完整 upsert/remove、后续成功对账均取消。订阅断开但主机仍在线时由既有 fallback 对账先恢复完整状态，到重订阅退避时刻自动重建并继续接收推送。代报（relayHosts）由 relay-manager 为每台远端主机创建同一 `createReporter`，与主流程共用同一官方判定、同一完整快照刷新与容错/重试路径。新增 `tests/r64-refresh-resilience.test.mjs` 15 条先红（b18abf1：14 红 1 绿，唯一绿为“等待子会话显示运行中”既有行为核对）后绿 15/15；原 `r64-official-state.test.mjs` 6 条保留。

### v0.1.18（2026-12-23）

- **本版给用户带来的变化（发版说明）**
  - **灵动岛显示与目标真实状态一致**：会话工作台升级后，已暂停、被手动停止、失败、额度用尽或等待用户处理的目标不会再被一直当成「运行中」；目标停下后带有完成提醒时会正常送达「已完成」，不需要用户先打开会话才能消掉错误状态。
  - **仍在等的目标继续算活跃**：上一回合正常完成、正在等待自动续跑或跨 Provider 接力，以及切号/切模型造成的临时中断，在目标尚未真正结束前仍显示为运行中，不会中途误报完成；草稿和从未启动的普通会话按原规则处理。
  - **新旧工作台与滚动升级兼容**：同时识别旧版目标的运行/等待/暂停结果和新版事实字段，四台主机分步升级期间各版本工作台都能正确上报；旧格式行为不变，并有跨仓漂移守卫防止工作台后续改字段后灵动岛静默误判。
  - **宿主与 SDK 对齐**：继续支持 Paseo `>=0.22.2`，本版 SDK（`@getpaseo/client`、`@getpaseo/plugin`）精确对齐当前 0.22.3 宿主；仅升级灵动岛、工作台仍为旧版时也保持原有兼容。
- 派单 154-B 发版前置 SDK 对齐（2026-12-23，独立提交，仅推 dev 不发版不改版本号）：本机宿主已为 `0.22.3`，`check-host-compile` 要求安装依赖与宿主一致。`package.json` 既有 `@getpaseo/*` 精确升级：runtime `dependencies.@getpaseo/client` `0.22.2→0.22.3`、`devDependencies.@getpaseo/plugin` `0.22.2→0.22.3`；`package-lock.json` 同步 root pins、两包 integrity/resolved 与传递 `@getpaseo/protocol`/`@getpaseo/relay` `0.22.3`。`paseo-plugin.json requirements.paseo` 保持 `>=0.22.2`，版本号/历史记录不动，未改 `scripts/` 母版。`npm run typecheck` PASS；`npm run build:check` PASS：`[check-host-compile] PASS host=0.22.3 installedSdk=0.22.3 id=paseo-island-reporter clientBytes=0 serverBytes=4903614 compileMs=16428`。证据 `fix-154/evidence-b/reporter-sdk-0223-*.log`。
- 派单 154-B 会话工作台新旧目标事实兼容（2026-12-23，基线 dev `e3f6772`，仅推 dev 不发版）：`server/classify.ts readActiveUnstalledGoal` 保留旧 `loop.state` 规则，同时识别新版无 loop 文档——`paused===true`、存在 `obstruction`、`lastTurn.outcome` failed/canceled 且非 `interruptedBySwitch` 一律判已停返回 null，使已暂停/已停且带 `finished` 提醒的目标立即释放 completed（不再被一直拦截成运行中）；`lastTurn=completed` 且未停按 continuationIntent/switchRelay 映射 waiting/resuming，`interruptedBySwitch=true` 的 canceled/failed 映射 resuming，继续活跃拦截中间完成。新增 `tests/sw-goal-fixture.mjs` 直接运行待发版 `session-workbench` 真实 `GoalEngine` 写出九场景文档夹具 `tests/fixtures/session-workbench-goal-docs.json`；新增 `tests/session-workbench-goal-contract.test.mjs` 7 条（含运行期重新生成对照的跨仓漂移守卫），红 5/绿 2→全绿 7/7，定向 `fix73b/classify/transitions`+新 55/55，typecheck 通过。REQ-11 入档；本仓无 CHANGELOG.md，版本说明沿用本文件。
- 派单 149（共享脱敏母版定稿同步，仅推 dev 不发版）：经 `sync-gates --apply --repos paseo-island-reporter` 同步 `shared/private-text-redaction.ts`，定稿母版 SHA-256 `58e29410020bb707c3520ad3de4133b705f53e6b9eb8b01a5d458bf0d485d653`；新增导出 `isSensitiveKeyName`、中文凭据标签（密码/口令/密钥/令牌）与 `credential`/`credentials` 敏感词尾规则；只同步共享产物，无本仓业务代码改动。 RPT 日志漏斗与 146-A SDK logger 稳定键节流保持原语义，全量门禁通过（typecheck/build:check/npm test/check-requirements/check-docs/check-log-sanitize/sync-gates --check）。
- 派单 143-A（audit-142-z1 §3.4 RPT01 必修 / RPT02 建议，基线 dev `a40f9ea`，仅推 dev 不发版）：① `RPT01`：真实 0.22.2 SDK 在 `reconnect.enabled` 下首次 `connect()` 遇错只排内建退避重连、不 reject；`server/daemon.ts connectLocalDaemon(signal)` 创建 client 后、`await connect()` 前即注册 `abort→client.close()`（已 abort 立即 close 并抛 AbortError；成功后保留监听至连接 close 并移除，close 幂等）；`server/relay.ts connectRoutedDaemon(serverId,signal)` 在 `hosts.client()` 路由建立阶段同接停止信号：等待 origin 打开远端路由期间 abort 立即 AbortError 拒绝、关闭 origin/local、迟到 routed API dispose，成功后 abort 接 routed.dispose()+local.close()，close 移除监听；`server/reporter.ts attemptConnect` 对 stop 取消静默收尾不记失败不排自有重试。真实 0.22.2 SDK 回归 4 例先红 0/4 后绿 4/4：回环端点接受即断，abort 后 SDK 定时器清空、监听零残留、2.6s 内零新拨号；relay 真实 origin 握手后路由请求无响应时 abort 有界拒绝且零残留；reporter pending stop 后 start 收尾。② `RPT02`：`server/reporter.ts fullList()` 以 `closedFirstListBlindWindow = !firstListSucceeded` 限定只有首次失败→成功才可在未确认令牌且无在途 POST 时 `flushImmediately()`；后续稳态成功不得再补发或重置预算。对抗回归 3 例先红 2 后绿 3/3：订阅不健康 + 未确认告警 + HA 持续失败时，3s→8s→15s 预算恰好一轮，耗尽后多轮 45s tick 零 POST/零 timer，随后心跳只兜底一次；稳态 snapshot 重同步不抢占在途重试；首次盲窗补发正向契约保持。证据 `artifacts/self-check-133/fix-143a/`（不入 Git）。
- 派单 140-B（R46 终审立项根治，仅推 dev 不发版、不改版本号、不打 tag）：
  - `RPT-R1`（先红后绿）：`server/reporter.ts` fullList 成功分支补「未确认告警令牌且无在途 POST 即立即 flush」。此前启动首拉失败盲窗内订阅更新消费的告警转换已置令牌，但立即 flush 被 `firstListSucceeded` 门控静默，首拉成功后无新转换时令牌要等 60s 心跳才送达（REQ-03 零延迟边缘缺口）。单飞守卫保证在途快照不丢失不重复，`prunePendingAlerts` 保证已查看/已恢复告警不补发；覆盖「拉取成功时上报仍未启用」组合。新增 6 条用例（核心 2 + 防护 4）。
  - `RPT-R2`（先红后绿）：`server/relay-manager.ts` "settings not ready" 日志按故障期去重（每次进入故障只记一条，恢复 ready 重置，再次故障可再记），根治 O1 45s tick + 持续 invalid 双故障态约 80 行/小时刷屏；同文件 "Relay skip: … is the local host" 同样按跳过 episode 去重（条目移除后重新加入可再记）。新增 2 条用例。
  - 出口表核对：server-only 无 RPC/智能体工具/客户端 UI 出口；daemon 日志错误详情统一走 `cappedDetail`，错误源为固定文案连接错误、网络错误与 HA URL，文件读取 fail-safe，无主目录路径泄漏面，不为凑改动而改（依据见 fix-140b 报告）。
- 派单 137-D（R46 集中根治，仅推 dev 不发版、不改版本号、不打 tag）：
  - `O1`（先红后绿）：`server/relay-manager.ts` 补齐本机 `server-id` 迟现时的**周期重读**，与本机上报的 G2-9 回退 tick 对称（`FALLBACK_TICK_MS` 45s；身份缺失期间 arm、拿到即 clear、`stop()` 必清）。此前 reconcile 只在 `start()` 与设置变更时触发，`server-id` 迟现且无设置变更会让代报（relayHosts）永久聋。「Relay idle」提示改为每轮空闲只记一次，避免周期 tick 造成约 80 行/小时的同构刷屏。新增 5 条用例（迟现恢复、迟现仍跳过本机单写者、持续缺失不刷屏、`stop()` 零定时器泄漏、启动即在位不 arm）。
  - `O2`（先红后绿）：`server/log-hygiene.ts` `cappedDetail` 的截断标记改为**计入 `cap` 上限**，结果严格 `<= cap`（默认 200），对齐共享 `redactAndCapLog` 的 G1-14 capText parity（原 slice-then-append 产出 `cap+1` 字符）；先脱敏后限长顺序不变，`cap <= 0` 返回空串。新增 `tests/log-hygiene.test.mjs` 6 条用例（含边界族与跨界秘密不残留）。
  - `S3`（叙述纠偏，行为断言零削弱）：G2-RPT-01 旗舰用例标题与注释由「真实抖动」改为「**合成最坏时序**」，并写明真实 SDK `owned.js:159-181` 正常路径在 `subscribe()` 内同步回放缓冲 snapshot（故「重建成功但无数据」正常路径不可达）、真实边界是 `overflow` 分支（:163-172）不同步回放；根治刷屏的因果准确表述为「**失败节流 + 抖动防护**」。
  - `C1`：`requirements.paseo` `>=0.22.0` → `>=0.22.2`。母版对齐：`sync-gates --apply` 同步门禁脚本与共享 `server/local-daemon-connection.ts`（137-M 的主目录脱敏 + JSON 引号键脱敏升级），运行时无业务改动。
- 派单 134-A（audit-133-g2 §5 根治，仅推 dev 不发版）：`G2-RPT-01` 运行期订阅 error 回调引入与建立失败同构的节流计数（首条+每第10），补齐与 POST/fullList/connect 失败日志一致的节流契约；`G2-RPT-02` `fullList()` 分页加代次与窗口增量守卫，分页 await 期间到达的订阅更新（新建/状态更新/删除）在 refill 后按序回放，旧页不再覆盖新更新（stop 清理窗口状态）；`G2-RPT-03` `stopController` 改为实例级，`stop()` 立即 abort 在途快照 POST（`AbortSignal.any` 关联 stop 信号与 15s 超时），停止后零迟到写入、零失败日志、零重试。`tests/reporter.test.mjs` 新增先红后绿最坏时序回归；REQUIREMENTS REQ-01/06/08 验收与绑定同步。
- 派单 134-A 精准返工（仅 `paseo-island-reporter`；因果措辞经派单 137-D S3 纠偏）：`G2-RPT-01` 重置判据修正——删除 `subscribeDirectory()` 建立成功末尾的 `resetSubErrorStreak()`，改为仅在收到健康 snapshot/update 数据时重置并输出 1 条恢复日志（`snapshot` 回调 + `update` 回调收到有效 `upsert`/`remove`，与 `resubDelay = 5000` 同一健康判据）；仅建立成功不重置，使「error→重建→收到数据前再 error」的抖动不会每轮误报 `recovered`。**因果口径（S3）**：真正根治刷屏的是 `ba78d3f` 引入的**失败节流**（首条+每第10）加上数据门控重置构成的**抖动防护**；本次重置判据返工是安全的，但在真实宿主正常路径上**行为中性**——真实 SDK `@getpaseo/client/dist/connection/owned.js:159-181` 正常路径在 `subscribe()` 内同步回放缓冲 snapshot，`ready` 仅在 accept 置 snapshot 后 resolve，故「重建成功但无数据」在正常路径不可达；其真实边界是 `overflow` 分支（:163-172）不同步回放而是 release + 重新 start。G2-RPT-01 用例为 **25 轮合成最坏时序**对抗（替身只记录 observer、不回放 snapshot；仅第 1/10/20 共 3 条 error、0 条误报 recovered，健康 snapshot 后恰好 1 条 `recovered after 25 error(s)`）并新增有效 upsert/remove 重置用例；G2-RPT-02/03 逻辑零改动。

### v0.1.17（2026-12-21）

- 派单 125-Fix-Z101：同步共享母版脱敏门禁 `check-log-sanitize.mjs` 的 `console.*` 全覆盖（consoleRe 扩展至 log/warn/error/info/debug/dir/trace/table，并覆盖 `process.stdout/stderr.write` 全部生产日志出口）；本仓仅同步该门禁脚本，运行时代码零改动。
- 派单 123-R42：`server/filter.ts` 新增 `resolveLocalParentId`（跨主机 `paseo.parent-server-id` 隔离），`server/classify.ts` 导出 `waitingCount` 并为 `classifyState` 增加可选上下文参数维持严格 5 级优先级，`server/transitions.ts` 实现同机活跃/待确认多层后代向主会话聚合（含环保护，排除 `closed`/`archivedAt`/`background`/`error`/普通 `idle`）与 `suppressedFinishedAt` 陈旧完成态抑制（防子会话刚结束到唤醒间隙假完成误震，真实完成 0ms 延迟），`server/reporter.ts` 传入 `serverId || undefined`；新增 `tests/r42-child-rollup.test.mjs` 与 `REQUIREMENTS.md` REQ-10 绑定。
- 派单 120-A（0.22.2 自检根治）：`G1-RPT-01` 删除 `snapshot` 回调提前置位 `firstListSucceeded = true`，仅在真实 `fullList()` 完成并写入 `agents` 后才放行上报，彻底根治启动期假 `0`；`G1-RPT-02` `fullList()` 成功分支对称补齐 `listFailStreak` 归零与恢复日志；`G1-RPT-03` SDK（client/plugin）精确升至 `0.22.2`（`requirements.paseo` 保持 `>=0.22.0`）；`G1-RPT-04` `server/daemon.ts` 接入重读 `paseo.pid` 的 `createLocalDaemonTransportFactory`（支持 Windows 管道轮换与一次性预打开本地回退）并绑定 `socket.once("close", () => socket.terminate())` 释放句柄；`G1-MASTER-04` 同步清理已退役 `readLocalCredentialText`/`legacyLocalCredential`/`sockPath` 引用。

### v0.1.16（2026-12-20）

- 派单 100-B（仅推 dev，不发版）：G1-09 本机自有 lean 连接 opt-in `projectless_workspaces`（`server/daemon.ts`，公开能力路径；真实 hello 帧捕获回归先红后绿），未来无项目工作区的主会话计入快照与告警、projectless 子会话仍排除；代报经 `hosts.client` 的远端能力上游边界在「能力与边界」如实注明。G1-10 `server/reporter.ts` 新增 `firstListSucceeded` 门控：启动期首次 fullList 失败且无订阅快照时，60s 心跳与设置回调跳过 POST（绝不发假 0，HA 保留上一运行期值），首次 fullList 成功（含已知为空）或首个订阅快照到达后恢复；start/stop 重置。既有场景 7 用例按新契约改写（断言不削弱），新增已知为空不门控锚用例。清单 `requirements.paseo` 升至 `>=0.22.0`；共享 `server/local-daemon-connection.ts` 经 sync-gates 同步 G1-14 严格限长（截断标记计入上限，≤maxLen）；门禁模板同步 check-log-sanitize 的 process.write 覆盖与 release 的 managed-install 强制。REQUIREMENTS REQ-02/REQ-05 验收与绑定同步。

### v0.1.15（2026-12-20）

- 对齐 Paseo SDK `0.22.1`（`@getpaseo/plugin` devDep 与 `@getpaseo/client` runtime dep 精确 pin），并移除 `0.22.0` 时期临时兼容依赖 `zod-aot`：上游 `0.22.1`（#14061）已在 `ws-outbound.aot.d.ts` 内联 `CompiledSchema` 本地接口，宿主编译器类型扫描不再需要该依赖（派单 76-B）。

### v0.1.14（2026-12-20）

- 派单 73-B（含批注 2）：目标模式中间态零延迟静默，仅语义层根治、不加人为防抖延迟。`server/agent-fields.ts` 的 AgentLike 增加可选 metadata；`server/classify.ts` 新增防御性纯函数 `readActiveUnstalledGoal`（严格校验对象/字段类型，缺失或畸形返回 null 绝不抛错），目标模式全中间态（活跃未 stalled 的 idle+finished、loop running/waiting/resuming）零延迟分类 running，静默草稿返回 null，目标真正完成/stalled 停摆 0 延迟释放 completed，waiting/error 0ms 优先告警。批注 2 取消原 3s running→completed 确认窗：`server/transitions.ts`、`server/reporter.ts` 与既有单测相对 b202d99 零改动（已推送历史以追加干净提交还原，未 force push）。回归：`tests/fix73b.test.mjs` 16 用例仅层 1 零延迟（先红后绿，20 连跑 0 失败）。

### v0.1.13（2026-12-20）

- 派单 65-B（R2-G2，C4）：`readConfig` 增加 try/catch 降级——`settings.read()` 是 RPC（SDK `settings.js` `defineRpc`），传输失败会 reject；现读取失败时保留上一份有效配置、打一条脱敏限长按失败次数节流的日志（对齐 dsh `SettingsGate` 的 `read_error` 语义），后续读取成功即恢复正常门控并清零。`index.server.ts` 的 `reporter.start()` 补 `.catch` 兜底，start 与设置变更回调零 unhandledRejection（R2-G2-03）。回归：`tests/fix65b.test.mjs`（注入 settings.read reject，还原真实 RPC 拒绝形状）。
- 派单 65-B（R2-G2，C2）：抽取 `server/log-hygiene.ts` 为本仓单一权威脱敏函数（`redactSensitive`/`errorDetail`/`cappedDetail` 先脱敏再限长 200/`shouldLogFailure` 首条+每第10），`reporter.ts` 改用共享模块；`relay-manager.ts` 的 reconcile/start 失败日志与 `index.server.ts` 的 start catch 全部收敛到该模块（reconcile 连续失败节流、成功清零），不再裸打 `err.message`（R2-G2-04）。回归：`tests/fix65b.test.mjs`。

### v0.1.12（2026-12-20）— 订阅重建单飞防泄漏 + 失败日志节流脱敏 + server-id 迟现重读（R20，派单 51-B/53）

- G2-2：`subscribeDirectory` 增加在途单飞守卫（`subscribing`/`resubPending`），重建 RPC 挂起跨 tick 时不再并发创建第二个泄漏订阅；settle 后若有待重跑请求再跑一次，error/stop 路径释放全部已建订阅。
- G2-7：`!result.subscription` 契约违反分支不再静默——补脱敏限长节流日志并与 throw 路径同样设置 `nextResubAt`/`resubDelay` 退避。
- G2-8：HA POST/fullList/connect 失败日志统一先脱敏再限长 200、首条+每第10节流、成功重置并打恢复日志。
- G2-9：本地 server-id 启动时缺失而后出现时，`attemptConnect`/回退 tick 重读并恢复上报（与 relay-manager 每轮 reconcile 重读对称）。
- 派单 53：同步 `check-requirements.mjs` 门禁、精确 ASAR Pickle 解码、共享 `local-daemon-connection.ts` 的 `redactAndCapLog`。新增 REQUIREMENTS.md 原始需求档案（9 REQ）。
- 升 patch：状态机/可观测性加固，无新用户功能；`requirements.paseo` 保持 `>=0.21.5`，SDK pin 与共享连接模块不变。

### v0.1.11（2026-12-19）— 订阅建立失败补节流日志（R16，派单 44-Y / B1-4）

- `server/reporter.ts` 的 `subscribeDirectory` 建立失败（`agents.list({subscribe:{}})` 抛错）此前静默进入退避，无任何日志；现补一条脱敏（复用 `errorDetail`）、限长 200 字符的日志，按失败次数节流：第 1 次与之后每第 10 次各打一条并携带累计次数，建立成功即清零。运行期订阅 error 路径的既有日志、45 秒回退轮询与 5s→30s 重订阅退避行为均不变。
- `FALLBACK_TICK_MS` 改为导出（与 `DEBOUNCE_MS`/`HEARTBEAT_MS` 一致），供测试按值驱动回退轮询。
- 测试：`tests/reporter.test.mjs` 新增 1 个用例（首次建立失败打一条、第 2~9 次静默、第 10 次再打、恢复后再次失败重新计为首次），harness 增加 `subscribeFailTimes` 注入；既有 104 用例保留，全套 105 通过。
- 升 patch：纯可观测性修复，无行为/契约变化；`requirements.paseo` 保持 `>=0.21.5`，SDK pin 与共享连接模块不变。

### v0.1.10（2026-12-19）— Paseo 0.22.0 适配：静态 legacyLocalCredential + owner 端点兼容回退（R13，派单 34/36）

- SDK pin 升 0.22.0（`@getpaseo/plugin` devDep；运行时 `@getpaseo/client`）。`server/daemon.ts` 拨号边界从已删除的每次尝试 `localCredential` 回调改为 0.22.0 静态 `legacyLocalCredential` 字符串：仅在回环 TCP 轨于客户端创建时读一次；owner IPC 仍预准入（不读凭据、hello 无 auth）。线上 hello 保持 `auth: { kind: "localCredential", token }` 格式；无密码守护进程在 0.21.6 与 0.22.0 均按 `unprotected` 放行无 auth 的 hello，混合版本升级窗口不受影响。
- 共享 `server/local-daemon-connection.ts`（舰队模板，5 仓逐字节一致）：0.22.0 凭据契约说明 + 失效安全的 `worker-owner-endpoint.json` 兼容回退，覆盖原地升级时 ≤0.21.6 supervisor 不把 `ownerEndpoint` 写入 `paseo.pid` 的窗口（采纳需 supervisorPid + serverId 双匹配、发布 worker 存活、同一本地 IPC 校验；owner IPC 仍第一优先）。
- `server/relay.ts` 的 MIGRATION(0.21.7/R12) 注释结论化：0.22.0 `hosts.client()` 签名语义不变（routed client 仅增 archiveWarnings opt-in，与只读代报无关），无需更换路由内部实现。
- 新增运行时依赖 `zod-aot` 精确 pin `0.21.9`（公共 npm）：protocol 0.22.0 发布的 `ws-outbound.aot.d.ts` 引用其 `CompiledSchema` 类型但未声明依赖，宿主编译器类型扫描缺它即硬失败。纯类型（运行时擦除、零 bundle 影响）；放入 `dependencies` 因托管安装执行 `npm ci --omit=dev`（派单 34 addendum 舰队决策）。
- 门禁加固：`scripts/check-host-compile.mjs` 新增 `--managed-install` 托管安装模拟（临时副本 + `npm ci --omit=dev` + 真实宿主编译），并纳入 `paseo-upgrade-check` 必跑项；0.22.0 宿主实测 PASS。
- 测试：共享模块套件新增 4 个兼容回退用例；既有 104 用例与门禁保留。升 patch：兼容适配，无新用户功能、未用 0.22.0 独有宿主 API；`requirements.paseo` 保持 `>=0.21.5`。

### v0.1.9（2026-12-19）— 代其他主机上报（R11，派单 31A）

- 新增 `relayHosts` 设置（version 保持 1：宿主设置存储在同版本下按当前 schema 解析，Zod 默认值自动补齐新字段，无需迁移）。
- 新增 `server/relay.ts`（解析 + 经 `hosts.client` 的路由连接）与 `server/relay-manager.ts`（按设置增删/重启代报实例）；代报实例复用 `createReporter` 全部断线/退避/单飞/告警语义。
- 快照 attributes 新增 `reporter`（写入方 serverId）；`enabled=false`、停止与卸载路径经核实本就不向 HA 写入任何状态，代报关闭不会覆盖其他写入方。
- 新增 `tests/relay.test.mjs` 与 reporter/payload 代报、断线、关闭用例。`requirements.paseo` 保持 `>=0.21.5`，SDK pin 不变。

### v0.1.8（2026-12-19）— 共享本机守护进程连接模块 + 失败日志带 cause（R10，派单 27A/29A）

- 接入舰队共享 `server/local-daemon-connection.ts`（sync-gates 同步，5 仓逐字节一致，仅依赖 node: 内置模块）：地址解析（owner IPC→pid.listen→config→默认，多监听逗号拆分、通配映射、本地性过滤）、就绪/无地址错误分类、统一重试与凭据读取集中化；`server/daemon.ts` 保留 ipcTransport 与 owner-first + ENOENT/ECONNREFUSED 一次性回退连接逻辑。
- 失败日志可观测性修复：`server/reporter.ts` 的 `HA POST ... failed`、`Full list failed`、`Daemon connect failed` 三处由仅打 `err.name`（恒为 TypeError）改为带 `err.message` 与脱敏后的 `err.cause`（code+message），根治 26B 第1项「只打 TypeError 不带 cause」；新增 redactSensitive 脱敏 Bearer/token/URL userinfo/query，杜绝凭据泄露。
- 新增 `tests/local-daemon-connection.test.mjs` 回归（多监听/通配/null 就绪回退/非回环拒绝/owner 优先/凭据/重试日志策略）。既有测试与门禁保留。升 patch：缺陷修复（可观测性）+内部重构；`requirements.paseo` 保持 `>=0.21.5`，SDK pin 不变。
