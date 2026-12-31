# Folio Benchmarks (`specs/005`)

独立可复现的 Bun 基准测试套件，用于对照 `specs/005-性能极限与最终验收.md` 与 `CONTRACT.md`，评估：

1. **真实同步内核对照（无网络内核组）**：直接调用实际 `core/index.ts` 导出的 `reduce(state, ops)`，与隔离固定版本的社区基准引擎（`@automerge/automerge@3.6.0`、`loro-crdt@1.21.4`）在同一确定性操作轨迹上配对随机轮次实测。
2. **正确性与语义边界核验**：纯 TS 参考实现（`src/reference.ts`）仅用作正确性预言机（绝不替代 Folio Core 计分），逐轮验证规范化可见值、多值寄存器（MVR）并发分支与版本向量，并如实区分完全可比（`comparable`）与部分语义可比（`partial-semantics`）。
3. **本机物理上限与链路理论下界（`specs/005 §5`）**：实测回环 HTTP 吞吐/RTT、顺序写与 `fsync` 磁盘写速率，按 LAN（1 Gbit/s, 1 ms RTT）、WAN（100 Mbit/s, 40 ms RTT）、弱网（10 Mbit/s, 150 ms RTT, 1% 丢包）计算不可并行传输下界与 100 倍物理受限判定。
4. **回环 HTTP 协议与网络效率（`specs/005 F05/F06`、`specs/001 P04`）**：使用 `folio-file` 预生成签名加密的日志块，在 `folio-server` 上计时 HTTP 传输。测试程序将 4 MiB 数据分成 8 个文件，模拟中断、按内容哈希续传和局部覆写。计时不包括日志生成、解密或落盘恢复。原生快照恢复由 `scripts/test_native.py` 验证。

## 依赖隔离

`benchmarks/` 拥有独立的 `benchmarks/package.json` 与 `benchmarks/node_modules`，不向仓库根目录引入任何运行时 npm 依赖（遵守 `CONTRACT.md`）。

```bash
cd benchmarks
bun install
(cd .. && bash core/build.sh && bash scripts/build-server.sh && bash scripts/build-cli.sh file)
```

固定对照版本：
- `@automerge/automerge`: `3.6.0`（WASM/Rust，保留 Map 多值并发冲突，删除与修改并发采用 add-wins）
- `loro-crdt`: `1.21.4`（WASM/Rust，LoroMap 为 LWW 语义；F01 使用官方最快 `shallow-snapshot` 并同时记录全量 `snapshot` 体积）
- `folio-core`: 自动探测 `../core/index.ts` 及其编译出的 `../build/libfolio.{dylib,so,dll}`，执行真实 `reduce()` 冒烟校验；若尚未构建则如实标记 `unavailable`，绝不伪造加速比或使用 JS mock 替代。

## 常用命令

以下均在 `benchmarks/` 目录下执行：

```bash
# 运行完整标准基线（10 轮配对随机 + 物理下界 + 回环 HTTP 网络效率），并输出 JSON 与 Markdown 报告
bun run bench

# 快速冒烟运行（3 轮，小规模）
bun run bench:quick

# 仅跑内核工作负载（10 轮配对随机）
bun run bench:kernel

# 仅跑本机硬件上限与 specs/005 §5 1 GiB 链路下界校验
bun run bench:physics

# 仅跑回环 HTTP 协议与网络效率（需要 folio-server 和 folio-file）
bun run bench:network

# 运行基准框架与正确性自测（也可从仓库根目录运行 `bun test benchmarks/tests/benchmarks.test.ts`）
bun test
```

### CLI 自定义参数

```bash
bun src/cli.ts \
  --profile standard \
  --rounds 10 \
  --warmup 2 \
  --seed 2026005 \
  --workloads F01-init-snapshot,F02-mixed-delta,F03-realtime-op,F04-hotspot-concurrent,F06-protocol-batch \
  --engines folio-core,automerge,loro \
  --physics \
  --network \
  --out results/baseline.json \
  --md results/baseline.md
```

可选 `--profile`：
- `quick`：快速功能/回归冒烟（默认 3 轮，1 轮预热）。
- `standard`：默认可复现内核基线（默认 10 轮配对随机，2 轮预热；单次执行控制在数秒内，避免高内存与长时间占用）。
- `acceptance-scale`：更大内存内核探针规模（5,000 键 / 200 次实时操作 / 5,000 条批量操作）。

## 工作负载与 `specs/005` 对应关系

| 编号 | 对应规格 | 测量内容 | 主指标 |
| --- | --- | --- | --- |
| `F01-init-snapshot` | `specs/005 F01` / `001 P01` | 多轮历史后导出快照 + 空端加载 + 5% 尾部增量追平 | 总完成时间、快照体积、吞吐 |
| `F02-mixed-delta` | `specs/005 F02` | 双端同基线并发混合增量（新增/更新/删除/改名）双向编码与合并 | 全量追平时间、线上字节放大率 |
| `F03-realtime-op` | `specs/005 F03` | 100 B 与 4 KiB 单条操作逐次提交、增量编码、解码与应用 | 单次操作 P95 延迟（另报 P50/P99/Max） |
| `F04-hotspot-concurrent` | `specs/005 F04` / `001 P03` | 3 写入者 90% 写入集中在 1% 热键 + 显式 `resolve` + 保留未解决冲突 | 总耗时、吞吐、多值冲突保留率 |
| `F06-protocol-batch` | `specs/005 F06` / `001 P04` | 结构化小操作整批编码、解码与应用 | 批量耗时、吞吐、线上字节 |
| `NET-F06-noop-poll` | `specs/005 F06` | 无变化重连 `GET /v1/spaces/{space}/blocks` 确认 | 耗时、线上控制字节、RTT |
| `NET-P04-unbatched/batched` | `specs/001 P04` / `005 F06` | 100 条小操作逐条 PUT vs 单个原生日志块 PUT | 请求数、线上字节、回环与 WAN 下界 |
| `NET-F05-resume-4MiB-*` | `specs/005 F05` / `001 P04` | 4 MiB 不可压缩与可压缩分块下载，50% 断开后按 SHA-256 续传 | 已验块重传字节（必为 0）、有效载荷速率 |
| `NET-F05-local-overwrite` | `specs/005 F05` / `001 T15` | 4 MiB 文件 2%（80 KiB）局部覆写的内容寻址分块上传 | 实际传输字节、相对全量节省倍数 |

## 统计与判定口径

- **配对随机轮次**：每轮按固定种子随机打乱引擎执行顺序，轮次间尝试触发 GC；资源采样（`process.cpuUsage()`、`process.memoryUsage()`）严格包裹在计时区间内，不混入未计时的基线历史构造开销。
- **加速比与 95% 置信区间**：按配对轮次计算逐轮加速比，进行 2,000 次固定种子自助重采样（bootstrap），报告中位数与 `[2.5%, 97.5%]` 区间。历史报告中的 `pass` 和 `fail_below_100x` 仅用于分析实验目标，不影响版本发布。
- **语义边界透明标注**：在 `F04-hotspot-concurrent` 中，`Loro` 的 `LoroMap` 采用 LWW 会丢弃并发落败分支，报告会如实标为 `partial-semantics` / `incomparable`，不与 MVR 静默混比。

## 当前已落盘基线与待补齐缺口

仓库保留了提交 `33469d8` 的历史结果。该版本使用 TS 增量封装及旧网络测试，不能与当前直接调用 Blood、预生成原生日志块的结果直接比较。

运行 `bun run bench` 后，实测基线保存在：
- `benchmarks/results/baseline.md`
- `benchmarks/results/baseline.json`

当前如实记录的验收缺口（见报告 `Honest Gaps` 节）：
1. 若 `core/index.ts` 与 `build/libfolio.{dylib,so,dll}` 尚未构建完成，`folio-core` 会保持 `unavailable`，整体验收状态为 `unverified`；一旦 `bash core/build.sh` 与 `core/index.ts` 就绪，直接重跑 `bun run bench` 即可获得真实对比与 95% CI。
2. 当前 `standard` 配置为便于快速复现的缩比内核基线；完整 `specs/005` 最终验收仍需接入完整 SDK/适配器/服务端后，补齐 10 万篇 Markdown、100 万条 SQLite 记录、1,000 次/轮实时延迟、5 分钟持续吞吐、1 GiB 真实链路传输、30 分钟空闲流量，以及 Runmark PeerStore / Syncthing / Obsidian Sync / restic / Borg 与五端嵌入开销（F07、F08）。
