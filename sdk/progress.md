# 同步进度事件 v1

每次 `sync` 产生一条独立事件流。GUI 可以订阅 SDK 回调，也可以启动原生 CLI 子进程。两种入口共用字段和状态。事件只发给本地宿主，服务端不接收文件名、记录键或同步进度。目录空间使用 `adapter=file`。直连时 `transport=peer`，发起端先上传再下载。`prepare` 阶段尚未加载持久化的连接设置，以后续事件为准。

```ts
import { Folio, type SyncProgress } from '@yee94/folio'

const space = await Folio.file.open('/Users/me/Notes')
const latest = new Map<string, SyncProgress>()
const unsubscribe = space.observe(event => latest.set(event.runId, event))
try { await space.sync() } finally { unsubscribe(); space.close() }
```

```bash
folio-file sync ~/Notes --server --progress
folio-sqlite sync records.db ./exchange --snapshot --progress-items
```

CLI 将事件逐行写入 stderr，stdout 保留原有结果 JSON。宿主应同时读取两个流，避免管道写满。`capabilities` 中的 `progressVersion` 为 1 时支持该选项。Blood 宿主可以为 `fengine.run` 提供自定义 `fengine.Observer`，替换默认的 `fengine.JsonLines`。SDK 回调同步触发，不等待异步结果，回调异常不影响同步。只在回调中更新缓存或入队，不要在回调里重入同一个 Replica。

## 展示规则

| 字段 | 界面用法 |
| --- | --- |
| `version`、`runId`、`seq` | 版本 1。按运行 ID 分组，序号从 1 递增。每次重试启动新一轮同步。 |
| `adapter`、`mode` | 适配器为 `file` 或 `sqlite`。策略模式为 `hosted`、`journal`、`peer`，准备失败时可能是 `unknown` 或 `local`。 |
| `transport`、`strategy` | `directory` 表示交换目录，`http` 包含 HTTPS，`custom` 表示自定义传输。`incremental` 增量、`bootstrap` 从快照恢复后追增量、`snapshot` 交换增量后发布快照。SDK 还可组合 `bootstrap+snapshot`。 |
| `stage`、`action` | 当前阶段与可选动作，见下表。阶段切换时清空旧条目。 |
| `block`、`item` | 可选的密文块摘要和本轮变更键。只有 `--progress-items` 或 `includeItems: true` 才可见键。文件键是相对路径，SQLite 键包含表名与编码后的主键。主键可能敏感，避免写入公共日志。 |
| `done`、`total` | 当前阶段完成量和总量，阶段切换后重置。`null` 表示未知或不适用，0 表示没有待处理块。 |
| `bytesIn`、`bytesOut` | 本轮已验证接收、已成功发送的密文累计字节，包含实际重传，排除复用分块、目录索引和 HTTP 头。 |
| `limitKiB` | 本次连接生效的平均速率上限（KiB/s），直连取两端较小非零值。`0` 表示未限速，`prepare` 阶段尚未确定。本机持久化配置从 `space.status()` 读取。 |
| `percent`、`elapsedMs`、`etaMs` | 总体估算百分比、已用毫秒、预计剩余毫秒。`etaMs` 为 `null` 时显示“估算中”或隐藏，不能显示为零。 |

| 阶段顺序 | 正在执行的操作 |
| --- | --- |
| `prepare` | 读取配置和状态，准备阶段发生错误时报告。 |
| `scan` | 恢复未完成写入、扫描本地变更。明细中的 `put` 和 `delete` 表示本批准备处理的项。 |
| `list` | 读取目标块索引。 |
| `bootstrap`（可选） | 下载指定快照。分块时按分块数加一次恢复计数。`reuse` 表示复用本地已校验分块。 |
| `receive` | 按增量块计数。`download` 下载，`verify` 校验，`merge` 合并，`apply` 写入本地，`accepted` 完成，`deferred` 表示依赖未到，重试不会重复增加完成量。 |
| `send` | 按待上传的增量块计数。`upload` 上传，`accepted` 表示目标已接收。 |
| `snapshot`（可选） | 发布快照，单块计 1，分块时另计一次 `manifest` 清单上传。 |
| `finalize` | 汇总结果。冲突数、缺失依赖数等以最终返回值为准。 |

总体进度按五个常规阶段和启用的可选阶段等权估算。阶段内有已知总量时叠加 `done / total`。累计时间达到 250 毫秒且已有进展后，剩余时间按已耗时乘以剩余进度与已完成进度之比估算。各阶段成本可能差异很大，特别是大文件扫描和慢网络，估时会调整。事件随操作边界更新，单个阻塞调用期间没有定时心跳。界面可以按帧刷新最新状态，保留终态。

`state` 初始为 `running`。仅 `completed` 显示 100% 和剩余 0 毫秒。`partial` 表示仍缺少依赖，`failed` 表示失败，SDK 的 `cancelled` 表示取消。CLI 退出码分别为 0、2、1。子进程被杀死时可能没有终态，应根据进程退出状态显示中断。同步成功只表示本轮交换结束，其他设备是否已应用仍以 `peerApplied` 为准。

当前接口覆盖原生同步引擎和 TypeScript 同步宿主。C ABI 的 `folio_read_progress` 仍用于读取已提交状态。自行编排网络传输的 Swift、Kotlin 或 C 宿主需要自行上报传输进度。
