# Folio 006 · 嵌入式增量事务、分区交换与恢复

状态为待实现。契约标识为 `folio.replication/1`。本规格细化 [001 的空间与分区](001-离线同步与空间隔离.md)、[003 的存储策略](003-存储模式与恢复来源.md) 与 [004 的嵌入接口](004-跨语言嵌入接口.md)。现有 CLI 和原生 ABI 的行为仍以 [集成契约](../CONTRACT.md) 为准。新增接口均为伪代码。

## 问题与责任

宿主已有数据库、账号与网络。它需要一次提交少数键的变更，原子保存业务视图和发送进度，并从任一获准副本恢复。当前 [批处理入口](../core/cabi.blood#L147) 在成功路径上复制状态并编码整个候选结果。分块读取只能减少单次输出缓冲，不能消除全量编码。现有 [文件适配器状态](../native/engine/replica.blood) 还绑定路径、适配器与设备身份。

Folio 负责因果合并、增量结果、授权范围内的交换、快照与恢复。宿主提供持久化、操作者身份、密钥保管、实际连接以及业务冲突规则。SDK 不引用 Tandem 或 Yuri 包，不启动常驻服务，不要求 File、SQLite CLI，也不提供任务锁、模型计费、在线心跳或实时消息总线。

| 工作项 | 复用 | 新增交付 |
| --- | --- | --- |
| F1 · 增量事务 | [操作与合并](../core/reducer.blood)、[编解码](../core/codec.blood)、[ABI](../core/folio.h) | 只返回变化键的候选结果，增量持久化和重开 |
| F2 · 宿主绑定 | [C、Swift、Kotlin 和 Bun 测试](../bindings/README.md) | 能力协商、线程隔离、崩溃恢复示例与宿主存储接口 |
| F3 · 分区交换 | [现有传输](../native/transport/transport.blood)、[交换逻辑](../native/engine/sync.blood) | 不依赖文件系统的流式交换状态机、缺口补偿、进度和流控 |
| F4 · 身份与权限 | [已有封装和校验](../native/wire/wire.blood) | 受宿主授权的写入者、代次、转发验证和撤权处理 |
| F5 · 快照与裁剪 | [副本恢复](../native/engine/replica.blood)、[存储模式](../server/README.md) | 分块导入导出、保护离线分支、完整切点与删除记录 |
| F6 · 可选托管 | [现有路由](../server/routes.blood)、[块存储](../server/blocks.blood) | 设备级授权、稳定分页、清单原子发布、缺口与过期处理 |

## F1 · 单分区增量提交

沿用 `scope, actor, seq, deps, key, kind, value` 与 `put / delete / resolve`。每个逻辑分区映射到不可复用的 `scope`，由宿主稳定绑定发行方、租户、应用、空间、集合、分区和格式代次。分区间没有共享序号，也没有隐含原子性。`actor` 唯一标识某个获准的写入实例。宿主在本地事务中连续分配该分区内的序号。

```text
Vector = map<actor, contiguousSeq>
HeadSet = all concurrent Op for one key, including deletes
Candidate = { txId, scope, baseVector, nextVector,
              changed: [{ key, heads: HeadSet }], accepted: [opId], duplicates: [opId] }
openReplica(binding, checkpoint?, tail?) → replica
replica.stage(batchId, expectedVector, ops) → pending | rejected
pending.read(offset, capacity) → bytes, nextOffset?, totalBytes
pending.commit() | pending.abort()
replica.progress() → vector, conflicts, pending, lastCommittedBatch
```

1. `stage` 检查绑定、预期向量、连续序号和因果依赖。每个句柄最多一个待决批次。缺依赖整批拒绝并返回 `missing_deps { actor, from, through }`，不部分应用。宿主可重新分批处理其他独立操作。
2. `changed` 以键排序，同键返回提交后的完整并发头集合，按现行规范排序。删除也是一个头。只含重复投递的批次返回空变化集，向量不前移。重复身份的内容与可核验记录不一致时返回 `conflicting_duplicate`。历史已裁剪且不能重新验证的旧序号不可写回，要求重新核对基线。
3. `expectedVector` 不等于当前向量返回 `stale_base`。`batchId` 只用于本地提交与重试，跨机去重基于 `(scope, actor, seq)`。不得把宿主存储游标当全局序号。只有显式 `resolve` 或覆盖相关分支的后续因果操作才能消去冲突头。
4. 增量路径禁止逐批复制所有键、遍历所有头或调用全量结果编码器。使用仅覆盖改动键的候选状态，确认后合入，放弃后释放。分块读取返回同一批次的稳定字节，重读不会再次应用操作。按需的全量读取与快照仍保留。

在 ABI v1 追加可选能力 `DELTA_TX`、`CHECKPOINT_STREAM`、`REPLICATION`，新增 `folio_submit_delta`、`folio_restore_delta`、`folio_checkpoint_*` 与 `folio_exchange_*`。复用原有 `read_result / commit / abort / close` 生命周期。旧 `folio_submit_batch` 的返回格式不变。宿主必须先查能力再解引用新符号，缺能力返回 `unsupported`，不把增量响应解释为全量状态。

## F2 · 宿主事务与恢复

```mermaid
sequenceDiagram
    participant H as 宿主工作线程
    participant C as Folio Core
    participant D as 宿主数据库
    participant P as 对端
    H->>C: stage 本地操作或收到的批次
    C-->>H: 变化键、向量与待确认句柄
    H->>D: 比较基线并原子写入操作、视图、进度和待发项
    alt 写盘成功
        H->>C: commit
        H-->>P: 确认已应用或发送待发项
    else 写盘失败
        H->>C: abort
    end
```

宿主持有权威持久状态。`commit` 只确认内存候选。跨进程不能共享句柄。绑定提供独立的参考宿主，其中同一事务写入 `head(scope,key)`、`vector(scope,actor)`、`journal(scope,actor,seq)`、`outbox(target,opId)`、消费位置与业务投影。对于只读接收方不产生本地新操作。转发时保留原始身份。

| 中断点 | 恢复与可观察行为 |
| --- | --- |
| `stage` 前或读取候选期间 | 重新打开上次持久状态。无确认、无新增序号缺口 |
| 数据库事务失败或预期版本冲突 | 放弃候选。加载最新基线后重算，不覆盖另一事务 |
| 落盘后、内存确认前 | 禁用失配句柄，按已提交切点加连续尾部重开。保留待发项，仅重建内存，不重放业务副作用 |
| 对端已落盘、应用回执丢失 | 重发原操作身份，对端返回同一连续向量，不产生第二次写入 |
| 账号切换、挂起、旧回调迟到 | 停止新提交，在事务边界取消。新授权开新句柄，拒绝旧代次回调 |

五端绑定共用错误码和一致性样本。每次原生调用后在同线程检查运行时错误，明确缓冲区归属、最大批量、并发限制、取消和释放。与其他 Blood SDK 同进程装载时测试双库线程和符号隔离。默认无文件扫描、额外子进程、网络监听或 UI 线程阻塞。

## F3 · 分区协议和移动端读取

新增不拥有套接字的交换状态机。宿主向 `exchange.receive(bytes)` 输入完整或分段数据，以 `exchange.next(maxBytes)` 取出待发送数据、所需本地读取或待应用批次。宿主提供已有鉴权字节流。`exchange.cancel()` 停止后续读取，持久进度仍可续传。网络、磁盘和流控由宿主执行，核心决定缺口、依赖、确认与下一步。

```text
Envelope = { version, type, scope, transferId, policyEpoch, payload }
Range = { actor, fromInclusive, throughInclusive }
Coverage = { scope, formatEpoch, applied: Vector, available: Range[], checkpointId? }
```

| 新增 type | 方向 | payload 和行为 |
| --- | --- | --- |
| `hello` | 双向 | `versions, features, maxFrameBytes, maxBatchBytes, grantRef`。校验版本、权限和限制后才能交换 |
| `coverage` | 任一持有者 → 请求端 | `Coverage`。只汇报可验证的连续进度与实际可供区间 |
| `want` | 请求端 → 来源 | `ranges[], byteBudget`。按向量求差，优先满足依赖 |
| `ops` | 来源 → 请求端 | `batchId, originalEnvelopes[], ranges[], more`。保持原签发者和操作顺序，禁止逐跳换作者 |
| `applied` | 接收端 → 来源 | `batchId, vector`。仅在 F2 已落盘后发出。链路 ACK 不代表应用确认 |
| `gap` | 任一端 → 对端 | `missing[], checkpointIds[], reason`。缺前序、已裁剪、基线过期分别报告 |
| `manifest` / `chunk` | 来源 → 接收端 | `checkpointId, cut, parts[], dependencies` / `partId, offset, bytes`。按 F5 校验 |
| `cancel` / `error` | 双向 | `code, retryable, resumeHint?`。授权变化拒绝自动重试，未知版本不能写入 |

各分区独立背压，单个来源断档不阻塞其他分区。传输层取双方上限中的较小值，大块按预算分片，接收端在分配内存之前校验总长度。按链路可设置总速率上限，交互优先。通过进度事件区分已保存、已接收、已应用、已追平、可独立恢复、缺口与冲突，分别报告项目数、字节、速率和预计时间，无法估算时返回未知。

`covers(have, need)` 要求同一绑定和格式代次，并且所有 `need[actor] ≤ have[actor]`，缺省值为零。不可比较时只能报告缺失分支。宿主可把这个判断用于移动查询切换。分页结果、搜索命中、只拿到部分键的手机缓存不能签发整个分区的 `applied`。需要真正离线编辑时订阅完整的独立分区。手机 UI 的分页和查询接口归宿主。

## F4 · 身份和权限

新增宿主授权适配，输入包含 `issuer, tenant, app, space, scopes, actor, operations, policyEpoch, expiresAt`。提供签发者验证、操作签名、密钥引用和撤销查询，沿用已审查的库与现有安全封装。第三方账号提供的设备身份需要显式映射到空间授权，绝不根据显示名、网络可达性或未经验证的自报字段做授权。

发送、接收、转发与快照安装前检查当前代次、作者资格及对象范围。中转者只能转发完整获准的原始记录，不能改写归属。撤销后阻止新读取和写入，失效的离线分支先隔离，重新授权后由宿主决定能否作为新修改提交。仅同步密文无法撤回对方已获得的明文。新设备重新加入后单独分配写入者，防止克隆设备共用连续序号。

## F5 · 恢复清单与裁剪

```text
Checkpoint = { scope, formatEpoch, policyEpoch, checkpointId, cut: Vector,
               parts: [{ partId, byteLength, digest }], requiredBlocks[], signer, proof }
```

来源冻结一致切点并流式导出，后续写入留在尾部。接收端先验来源、绑定与策略，再逐块校验长度和完整性。多来源续传必须匹配同一清单与块标识。暂存到新代次，完整性确认后在一个宿主事务切换活动指针。取消、配额不足、缺块和错误签名都保留上一完整视图。

已有副本先保存本地未发操作及其依赖。远端切点不能覆盖本地已应用向量时，先取得两边缺口并合并，或保留旧副本等待完整来源。不能直接取两边向量最大值。过期副本持有旧版删除前的值时，先安装带删除屏障的快照，再允许写入。裁剪前验证替代快照、依赖块、必要尾部和指定恢复来源的实际确认。超出保留窗口的旧设备须重建基线。删除屏障不得仅按经过时间移除。

## F6 · 托管与错峰上线

F6 是可选服务端能力，F1–F5 验收可以完全离线。保留现有 `/v1` 兼容接口，新增 `/v2/spaces/{space}` 下列接口与独立设备授权。使用 v2 的空间必须禁用可绕过设备撤销的旧共享凭证路径，不可因协商失败自动切回 v1。

| 路径 | 请求和结果 |
| --- | --- |
| `GET /blocks?cursor&limit` | 首次冻结清单上界，游标绑定租户、范围、上界与策略代次。返回 `items, next?, cut`。过期后显式重新列举 |
| `PUT /blocks/{id}`、`GET /blocks/{id}` | 复用不可变密文块、配额和内容校验，支持分段读取。重复 PUT 不重计容量或重置保留期 |
| `POST /checkpoints` | 校验权限、请求 ID、预期清单修订和所有引用块已落盘后原子发布。冲突保留原完整清单，由设备合并后重试 |
| `GET /checkpoints/{id}` | 返回可验证清单与完整性状态。服务只保证密文块齐全，由授权设备验证内容、签发者与实际可恢复切点 |
| `GET /status` | 返回模式、策略代次、容量、最后完整清单、日志可读区间和淘汰进度。语义向量仅在端上解密 |

`hosted` 允许快照、增量和必要引用块。`journal` 只收有上限和保留期的增量，过期报告缺口，不能当备份。`peer` 对业务存储请求在读取正文前拒绝。变更存储模式时先冻结旧代次上传，核验至少一个恢复来源，分别报告远端停写、清理和备份到期。旧凭证、失效游标和超额请求均不改变已确认进度。

## 交付与验收

先交付 F1、F2 和跨语言样本，再用内存双向流验收 F3、F4。F5 在离线设备与截断日志场景验收，F6 单独验证真实服务。新增接口实现时更新 `CONTRACT.md`、头文件、绑定与服务文档。沿用 [005](005-性能极限与最终验收.md) 中的测量边界，分开记录核心、持久化、加密和真实网络。

| 验收 ID | 场景 | 通过条件 |
| --- | --- | --- |
| FR01 | 相同操作分别走全量与增量接口，乱序、重复、并发编辑和删除 | 重建后的规范化状态逐键相同，冲突头和向量一致。旧接口结果格式不变 |
| FR02 | 分别预装 500、1,000、10,000、50,000 个键，单写入者，等长改写同一键 | 输出只有一组变化头和向量。固定长度标识、向量与值时，输出与无关键数无关。禁止全状态复制或全量编码。报告 P50、P95、峰值内存与调用次数 |
| FR03 | 在 F2 的每个中断点终止进程，重启并重发 | 任一时刻只有完整旧版或新版。无漏项、重复副作用或虚假进度。五端绑定同样本一致 |
| FR04 | 三个副本多跳、断档、换来源、重复转发、权限到期 | 原始身份保持，缺口前停住，补齐后收敛。越权记录隔离，其他分区继续 |
| FR05 | 手机只读一页、完整副本间向量不可比较、服务节点切换 | 不对未读分区回执。版本不倒退，未补齐的分支明确可查 |
| FR06 | 离线编辑与删除并发、切点落后、快照缺块、导入中断及旧副本复活 | 本地待发分支保留，失败时原视图可用。不能复活被遗忘数据或伪造已追平 |
| FR07 | 三种存储模式、并发发布、分页期间新增和过期、整机丢失后重建 | 仅 `hosted` 且材料齐全时可独立恢复。重传不重复计量，禁止越权降级和旧代次写入 |
| FR08 | 同进程运行其他 Blood 库、挂起与撤销、关闭后回调 | 无跨实例状态、悬挂句柄或线程错误。纯 SDK 工作流不拉起 CLI |
