# Folio 007 · 多来源增量复制与恢复

## 一、结论

1. 在 [006 的 F2–F5](006-embedded-replication.md#f3--分区协议和移动端读取) 上增加跨来源计划器。复用现有单来源交换与快照格式。离线笔记、多端资料库和备份恢复可使用同一个接口。
2. 核心拥有缺口、分配、依赖与确认。宿主提供授权、单调时钟、可用来源、可选成本估计、网络和持久化。核心不打开套接字，不感知网络拓扑、业务对象或特定传输库。
3. 同一份数据只安排一次有效读取。允许并发接收，按分区和依赖提交。多来源传输不得改变单来源合并结果。

```mermaid
sequenceDiagram
    participant H as 宿主
    participant P as Folio 计划器
    participant A as 来源 A
    participant B as 来源 B
    participant S as 宿主事务存储
    H->>P: 提交授权范围、目标切点与来源摘要
    P-->>H: 分派互不重叠的读取任务
    par 并行读取
        H->>A: want 第一段
    and
        H->>B: want 第二段
    end
    B-->>H: 第二段先到
    H->>P: 校验并暂存，等待前序
    H->>P: A 断开，释放未完成部分
    P-->>H: 从有覆盖的 B 补第一段
    H->>B: want 剩余缺口
    B-->>H: 第一段
    H->>P: 输入原始操作
    P-->>H: 按依赖提交批次
    H->>S: 同一事务写入数据、进度和待发送记录
    S-->>H: 持久提交成功
    H->>P: 确认已提交向量
    H->>B: applied
```

第二段提前到达不能推进连续进度。若 B 缺少第一段，明确报告缺口，其他分区继续运行。

## 二、接口和责任

复用 `core/folio.h` 的 `folio_exchange_*`、`folio_checkpoint_*` 和 F2 事务。新增可选 `planner/1` 本地能力。以下为伪代码，宿主可用旧交换协议驱动，线上不要求所有来源同步升级。

```text
Source = { ref, policyEpoch, coverage: Coverage[], expiresAt,
           cost?: { setupMs?, rttMs?, receiveBps?, queueMs?, sharedBudgetRef? } }
Target = { scope, formatEpoch, required: Vector, manifestRef? }
Budget = { maxSources, maxInFlightBytes, maxStagedBytes, maxBatchBytes }
open(binding, policyEpoch, durableState, targets[], budget) -> plan
update(plan, sources[], now) -> void
next(plan, now) -> Action[]
Action = Fetch { lease, sourceRef, scope, ranges | manifestPart, byteLimit, expiresAt }
       | Commit { batchRef, scope, expectedRevision, dependencies }
       | Release { lease, reason } | Wait { reason, nextWake? } | Complete { durableCut }
report(plan, event, now) -> void
Event = Received { lease, verifiedBatchRef, bytes } | Failed { lease, reason }
      | Committed { batchRef, durableRevision, applied } | PolicyChanged { epoch }
progress(plan) -> Progress[]
cancel(plan) -> void
```

`lease` 是进程内的一次任务分配，与交换 `transferId` 由宿主关联。只接受核心校验过的批次引用。每个计划单线程推进，宿主并行执行返回的 I/O。`next` 只返回新增动作，重复提交事件幂等。来源摘要只影响调度，不赋予权限或证明已完成。宿主在单一绑定内为重叠目标共享计划。时间、成本与输入顺序固定时，输出可重放。

| 接口方向 | 复用与变化 |
| --- | --- |
| 持有者 → 请求端 | 复用 `coverage` 的可供区间和 `checkpointId`。老端仅有向量时按单源小批验证，不能据此推断已裁剪的数据仍可供应 |
| 请求端 → 持有者 | 复用 `want`，由计划器限定区间和字节。若现有绑定不能限定范围，新增本地 exchange 输入。旧端不能按块寻址时只从单一来源流式恢复 |
| 持有者 → 请求端 | 复用 `ops / gap / manifest / chunk`。多来源按块读取需协商 `partRead/1`，新增 `wantPart {checkpointId, manifestDigest, partId, offset, byteBudget}` 由请求端发出。授权、长度和偏移检查沿用 F5 |
| 接收端 → 持有者 | 复用 `applied / cancel / error`。仅确认对应批次已持久应用的连续范围，未确认发送保留待办。双向同步各自维护接收计划和发送确认 |

## 三、计划规则与失败恢复

**目标固定到一次可验证的切点。** 宿主指定需要覆盖的已授权分支，计划器求其相对本地连续进度的缺口并递归补依赖。覆盖多个来源的目标要求不代表本机已应用。新写入进入下一轮尾部追赶，目标未知时返回 `unknown_target`。禁止把发现失败解释为空集合。

1. 用 `(binding, scope, formatEpoch, actor, range)` 或 `(manifestDigest, partId, offset range)` 标识工作。先减去已提交、已校验暂存和有效分配，再与来源实际可供范围求交。优先解除依赖和处理仅一个来源拥有的区间，给其他分区保留轮转机会。
2. 按来源排队、建连、往返和待取字节的预计完成时间分配下一批。没有成本样本时按最少在途量轮转。共享出口受同一预算约束。默认试验从两个并发来源开始，小于一批的缺口只选一个。按接收能力收缩窗口，给最早缺失前序保留一批预算，防止乱序占满暂存后无法推进。
3. 每批校验原作者、范围、绑定、策略代次和依赖。拒绝越界数据，重复操作按原始身份去重。同一身份不同内容隔离并报错。提交前再次核验权限和持久版本，遇到并发本地写入重新计算缺口。提交失败不发 `applied`。乱序缓存有界，溢出时暂停后续段。
4. 断流、来源离线、租约超时或返回 `gap` 时释放未完成部分。进度持续推进时可续租。迟到数据不得占用新租约或重复提交。无来源进入 `missing_source`，等公告变化或宿主退避唤醒。撤权立即取消、清除不再获准的暂存并隔离离线分支。重启按持久状态和重新验证的暂存清单重建，内存租约失效。
5. 日志已裁剪时选择可验证基线。不同来源必须匹配同一签名清单、切点、格式、分块长度与摘要。切换清单时不得混装。保留旧视图和未发本地写入，按 F5 验证删除屏障、依赖块和尾部，在事务中切换。空间不足、签名错误或取消时保留旧视图。

日常传播沿用宿主现有增量通知和周期核对。允许具备再分发权限的副本供应原始记录。先用覆盖摘要跳过无差异读取，保留最终全范围核对。首版不改变成员发现、冲突规则或裁剪策略。

**空闲准入。** 计划器不创建定时器、心跳或测速任务。`lease` 只表示本地工作分配，续期由已发生的进度事件驱动，不产生续租帧。成本未知时直接使用已有覆盖和在途量，不能为排名要求宿主探活。多个活跃任务只向宿主返回最近一个必要截止时间。无活动任务或等待来源公告时省略 `nextWake`，`progress` 只读。用虚拟时钟跨越多次旧租期并重复读取进度，验证新增取数、核对、控制帧和定时唤醒均为零。保留真实任务超时、取消及授权到期处理。

## 四、观测与验收

`Progress` 按计划和分区输出 `targetKnown, missingRanges, activeSources, inFlightBytes, stagedBytes, uniqueAppliedOps, receivedBytes, duplicateBytes, reassignedBytes, waitReason, lastDurableAdvance, phase`。阶段区分计划、接收、依赖等待、提交、基线安装和追平。原因至少含 `no_coverage / pruned / dependency / quota / policy / storage / source_lost`。重分配统计任务量，重复字节统计实际重复接收，两者不能相加。目标大小无法估算时不报告百分比和 ETA。默认输出计数和临时引用，不输出键、原始向量或内容。

| 顺序 | 归属与改动 | 独立交付条件 |
| --- | --- | --- |
| F7 | `core/exchange.blood` 旁新增计划器和可重放模拟器 | 使用内存来源与虚拟时钟，验证不同到达顺序、未知成本、部分覆盖、断源、晚到包、背压和公平性。与单源对照，数据、冲突、删除和连续向量一致 |
| F8 | `core/checkpoint.blood`、`core/exchange.blood` 增加指定块读取与恢复 | 两个离线文件来源各持部分块也能完整恢复。混清单、损坏块、并发编辑和崩溃重启都不丢失原视图或本地操作 |
| F9 | `core/cabi.blood`、`core/folio.h`、`core/index.ts`、其他绑定及 `CONTRACT.md` | 增量能力检测、资源释放、进度事件和单来源降级跨绑定一致。独立样例用模拟传输复制文档库，记录内存峰值、重复字节和追平耗时 |

关闭计划器时取消在途任务，从已持久切点接回原单来源交换。旧客户端不能解释的新消息不得下发。计划器不引入新的永久存储格式。

## 五、F7–F9 必须先通过的时序测试

用 `core/exchange_tests.blood` 同级测试驱动公开计划动作，`sdk/replication.test.ts` 同级验证跨绑定结果。宿主只控制时钟、来源交付和事务完成顺序。固定初始连续进度 0、目标 6，A 供 1–3，B 供 4–6，C 供 1–6。另设独立分区 Q。期望值手算，禁止用计划器输出生成期望。

| 编号 | 事件顺序 | 必须保持的事实 |
| --- | --- | --- |
| FR01 | B 先到 → B 重复到 → A 到 → 持久提交 | A 到之前连续进度始终为 0，不能发应用确认。最终 6 条操作各生效一次。交换 A/B 顺序结果一致 |
| FR02 | A 失联 → C 接管 → A 迟到 → C 到达 | 只重派未完成范围。旧事件不能释放 C 的租约或推进两次。反序覆盖 C 先完成 |
| FR03 | 租期结束前一刻、恰好结束、结束后一刻收到进度或取消 | 有效区间左闭右开。到期事件以租约代次判定，已取消工作不复活。无网络续租和空转 |
| FR04 | 暂存被后序占用 → 前序到达 → 提交阻塞 → Q 接收 | 前序有保留预算，内存不越界，Q 能推进。释放阻塞后可收敛 |
| FR05 | 依次在提交前、事务中、提交后确认前、确认后崩溃 → 重启 → 重投 | 前两者无部分提交。后两者不丢记录、不重复应用。任一应用确认都能从持久视图恢复 |
| FR06 | 正在导入快照 → 本地写入 → 来源切换 → 混入另一清单或损坏块 → 恢复 | 错块不进入活动视图。只续取同清单缺块，保留并发本地写入和删除屏障 |
| FR07 | 校验后提交前撤权 → 旧任务完成 → 新代次重授 | 旧代不得提交或确认。提交先于撤权时保留合法历史并按当前权限隔离。未受影响的 Q 继续 |
| FR08 | 两个作者并发写 → 一支断档 → 日志裁剪 → 基线补齐 | 未覆盖分支不能报追平。冲突与删除按既有语义保留，最终结果与已知单源样例一致 |
| FR09 | 来源为空、仅旧端、来源恢复、取消、重复读进度 | 目标未知不报告完成。旧端不收新消息。无任务时跨多次租期无新增动作、核对、帧和唤醒 |
| FR10 | 同时写入新尾部 → 旧切点追平 → 再次调度 → 来源撤回 | 已完成切点不漂移，新增操作不丢失，待发记录仅被对应接收方持久确认清除 |

每个编号逐条先红后绿。核心和宿主用同一事件表对照，逐步核对向量、动作、确认和资源上限。按 `package.json` 先 `bun run build`，再 `bun test --timeout 30000 core/ sdk/`，交付前跑 `bun run check`。所有断点使用受控事务屏障，禁止用真实睡眠猜测顺序。未实现用例不计通过。

## 六、v0.2.0 集成契约（Yuri）

`YURI_FOLIO_SDK_PATH` 指向 `Folio/sdk/replication.ts`，`YURI_FOLIO_LIB_PATH` 指向 `Folio/build/libfolio.dylib`（Linux `.so`，Windows `folio.dll`）。Bun 动态导入 SDK 后显式调用 `sdk.loadFolioLibrary(nativePath)`，沿用 `folio.replication/1` 与原 `FOLIO_REPLICATION_CAPS`。ABI 1.2 增量导出 `FOLIO_CAP_PLANNER = 64n`、`FOLIO_CAP_PART_READ = 128n`。同时检查 `typeof sdk.openPlanner === 'function'` 和 `lib.hasCapability(64n)`，缺任一项回退原单来源交换。只有双方都声明 `partRead/1` 才用指定块读取。`folio_planner_open / folio_planner_submit / folio_planner_read / folio_planner_close` 由 SDK 按需加载。

```ts
// 已有 Vector、Range、Coverage、Op 类型保持原样。now、expiresAt、leaseMs 用单调毫秒。
const plan = sdk.openPlanner({lib, binding: 'space-id', policyEpoch: 1,
  durableState: [{scope:'P', vector:{}, revision:0}],
  targets: [{scope:'P', formatEpoch:1, required:{a:6}}], // null 表示未知
  budget: {maxSources:2, maxInFlightBytes:131072, maxStagedBytes:196608,
    maxBatchBytes:65536, maxBatchOps:3, leaseMs:30000}})
plan.update([{ref:'A', policyEpoch:1, expiresAt:60000,
  coverage:[{scope:'P', formatEpoch:1, applied:{a:3},
    available:[{actor:'a',fromInclusive:1,throughInclusive:3}]}]}], 0)
const actions = plan.next(0)
// 所有调用同步。动作与事件的判别字段为 type，值使用下列小写写法。
type Action =
  | {type:'fetch', lease:string, sourceRef:string, scope:string, ranges:Range[], byteLimit:number, expiresAt:number}
  | {type:'commit', batchRef:string, scope:string, expectedRevision:number, dependencies:Vector, ops:Op[]}
  | {type:'release', lease:string, reason:string}
  | {type:'wait', reason:string, nextWake?:number}
  | {type:'complete', durableCut:Record<string,Vector>}
type Event =
  | {type:'received', lease:string, ops:Op[], bytes:number}
  | {type:'progress', lease:string, bytes:number}
  | {type:'failed', lease:string, reason:string}
  | {type:'committed', batchRef:string, durableRevision:number, applied:Vector}
  | {type:'rebase', scope:string, revision:number, vector:Vector}
  | {type:'policyChanged', epoch:number, scope?:string}
// plan.report(event, now) 返回 void。update 全量替换来源。batchRef 等于对应 lease。
const partitions = plan.progress() // 第四节字段，scope 标识分区，missingRanges 为数量
plan.cancel() // 后续 next 取一次 release
plan.close() // 幂等，先于 lib.close()
```

宿主先验证授权和原始信封，按 lease 保留信封，`received` 传其中的 `op`。核心复核分区、范围、连续性与依赖，拒绝仅凭字符串声明已校验。收到 commit 后按 expectedRevision 和当前策略执行 F2 事务，事务成功才报告 committed 并向对应来源确认。并发本地事务或快照安装后用 rebase 传最新持久状态。新尾部另开计划，跨计划隔离旧回调。等待时仅使用最新 nextWake，省略时无需定时唤醒。

SDK 分发时保留 `sdk/planner.ts`、`sdk/replication.ts` 与 `core/{index,types}.ts` 的相对路径。`createExchange({...,manualWant:true,partRead:true})` 关闭自动索取，覆盖交换后通过 `exchange.want(ranges,byteLimit)` 驱动指定范围。`available` 省略表示旧端只有向量，显式空数组表示无区间。存储失败以 `failed` 上报 `lease:batchRef, reason:'storage'`，存储就绪后调用 `update` 恢复。

快照部分单独使用 `openCheckpointRecovery(manifest,{scope,policyEpoch,trustedSigners,cache})`。`next([{ref,partIds}],limit)` 返回带来源的请求，交给 `exchange.wantPart()` 或离线文件读取。来源用 `readCheckpointPart()` 检查清单与范围后 `providePart()`。接收端 `receive(request,bytes)` 逐块校验，`install(host,requiredBlocksPresent)` 完成事务切换，再给增量计划 `rebase`。`close()` 清除本次在途数据，保留宿主提供的已校验块缓存。详见 [ABI 契约](../CONTRACT.md#multi-source-replication-abi-12) 和 [验收记录](007-results.md)。
