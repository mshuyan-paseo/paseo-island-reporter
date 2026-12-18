# 灵动岛状态上报

把本机 Paseo 主会话的实时状态上报到 Home Assistant，供 iPhone 灵动岛汇总显示。插件只观察本机主会话；跨主机汇总、显示拼装与推送全部由 Home Assistant 侧完成。

## 工作方式

- 通过官方 `agents.list({ subscribe: {} })` 目录订阅监听本机代理更新；断线重连后按全量快照对账，订阅出错时回退到周期巡检并带退避重建订阅。
- 主会话判定：labels 中既无 `paseo.parent-agent-id` 也无 `paseo.parent-server-id`（任一存在即为子会话，含父会话在别的主机的跨主机子会话），且非 background、未归档、非 closed。
- 状态判定（一个会话只归一类，优先级 待确认 > 出错 > 已完成 > 运行中）：待确认＝有待处理权限或 attentionReason 为 permission；出错＝status 为 error 或 attentionReason 为 error；已完成＝idle 且 attentionReason 为 finished（用户在 Paseo 查看后由宿主清除）；运行中＝running/initializing，或 idle 但 waitingOn 大于 0。其余（空闲已读、closed）不计为活跃。
- 上报：状态变化去抖约 1 秒后 POST 快照到 `{haUrl}/api/states/sensor.paseo_island_<hostSlug>`（state 为活跃会话数，attributes 含 server_id、host_label、updated_at 与各会话 id/title/state/since），另每 60 秒心跳重发；会话进入待确认/出错/已完成时 POST 转换事件到 `{haUrl}/api/events/paseo_island_transition`。插件启动后的首个快照不补发历史转换。hostSlug 由 serverId 规范化为小写 [a-z0-9_]。

## 设置

在 Paseo「设置 → 插件 → 灵动岛状态上报」中配置：

- enabled：总开关，默认开启。
- haUrl：Home Assistant 外部地址（例如 `https://60.205.221.217:7446`）。
- haToken：Home Assistant 长期访问令牌（敏感，仅保存在 daemon 主机的插件设置中）。
- hostLabel：主机显示名，留空时取主机名。

设置保存在 daemon 主机，由桌面端与手机共享，保存后即时生效。

## 能力与边界

- 只读官方代理目录与快照字段；不读取 daemon 私有会话文件，不通过 execCommand 调 CLI 取数（仅只读 `server-id` 用于实体命名，与 question-push 同一先例）。
- 只上报本机主会话；本机与跨主机子会话绝不计数。
- HTTP 失败仅记录不含令牌的日志，等下一次变化或心跳自然重发，不做无限重试。
- 支持 Paseo `>=0.21.5`，server-only，无客户端 UI，不修改宿主程序文件。
