# Folio 007 验收记录

本仓版本 0.2.0，`folio.replication/1`，ABI 1.2，能力掩码 `0xff`。macOS ARM64 使用 Blood 0.0.28 和 Bun 1.5.0。起点为 ABI 1.1 的 20 个 Bun 测试。下列结果只涵盖 Folio。

## 重放

```sh
export BLOOD_BIN="$HOME/.blood/bin/blood"
export PATH="$HOME/.blood/bin:$PATH"
bun run build
BLOOD_NO_VERDICT_CACHE=1 "$BLOOD_BIN" test
bun test --timeout 30000 core/ sdk/
FOLIO_NIGHTLY=1 bun test ./sdk/multi-source.test.ts
bun run simulate 240
bash bindings/scripts/test-all.sh
bash bindings/scripts/build-aar.sh all
bun run check
```

`sdk/multi-source.test.ts` 内的 `declared` 独立声明编号与变体。运行时拒绝重复注册，并在结束时核对注册和成功记录。`sdk/recovery.test.ts` 另有两组协商与两组离线恢复测试。`core/planner_tests.blood` 直接回放核心命令。每步由外部时钟、输入事件与事务断点推进。测试对照中，P 初始为空，a 的目标为 6，A 可供 1–3，B 可供 4–6，C 可供 1–6。第三次操作删除 k3。Q 使用独立向量。

## 首个失配和最终断言

第一轮在可加载且能比较本地切点的 ABI 上运行。26 个 SDK 变体中，25 个失败，确认后重启在基线上已经通过。另有一条缺失变体汇总失败。Blood 新增的四组初始断言均执行失败。后续针对每个新增故障单独重放。

| 编号 | 观察到的红灯 | 绿灯核对 |
| --- | --- | --- |
| FR01 | 请求 A、B 得到空集 | ABB、BAB、BBA 同刻和顺序投递，提交前进度不变，6 条唯一应用，删除保留 |
| FR02 | 初始分配数 0，预期 2。另测重启后旧租约命中新计划 | AC、CA 各两序，只补 1–3。接管前后的事件互不覆盖，重启隔离旧引用 |
| FR03 | 首次调度没有截止时间 10 | 9、10、11 三个时点分别进度和取消，9 可续至 19，10 起失效 |
| FR04 | 首次调度未给前序留任务。单槽满时无法读取依赖，事务失败会立即重试 | P 提交阻塞时 Q 先行，暂存上界 3072 B。单槽释放后先补 b，再取 a。存储失败等显式唤醒 |
| FR05 | 远端批次在四个断点均意外成功 | 提交前与事务中重启均为空，落盘后重启保留向量和 outbox。再投无副作用，确认后仅移除目标接收方待办 |
| FR06 | 安装后丢失 b 的第 1 条写入。手动模式错误发送自动 want | 旧端没有 wantPart，协商后接受指定偏移。两个独立文件来源、坏块、混清单、依赖块、重启续取和事务切换均有断言 |
| FR07 | P 和 Q 无任务可提交 | 提交与撤权交换顺序，历史保留，失效提交无效，Q 独立，重授使用新租约 |
| FR08 | 断档没有分配，后续裁剪场景报告 dependency 且丢弃已验尾部 | 真实 SQLite 裁剪、并发作者冲突、删除与签名快照，已收尾部在安装后直接提交，逐键对比单源 |
| FR09 | 重复 next 反复返回 wait，旧端向量没有小批请求 | 未知目标保持等待，权威空切点可完成。旧端串行探取，空闲不产生新动作和唤醒 |
| FR10 | 无固定范围，随后测得返回了超出目标的 `{a:4,b:1}` | 旧切点保持 `{a:3}`，新计划只取第 4 条，对端确认分离 |

原始日志保留于工作树的 `build/fr-red.log`、`fr-core-red.log`、`fr06-red.log`、`fr-extended-red.log`、`fr-lifecycle-red.log` 和 `fr-cut-red.log`。最终结果见同目录 `fr-green.log`、`fr-check.log`、`fr-blood-all.log`、`fr-nightly.log`、`fr-bindings.log`、`fr-aar.log`、`fr-linux.log` 和 `fr-linux-bun.log`。

## 结果

Blood 全仓 79 项执行通过，未使用缓存，跳过和拒绝均为 0。Bun `core/ sdk/` 共 93 项通过，其中 69 项计划用例含种子 0–31，4 项恢复用例，原有 20 项。扩展计划测试 1037 项通过，含种子 0–999。Linux ARM64 和 x86_64 分别在 Colima 容器中运行 73 项新用例与 C 测试，x86_64 使用模拟执行。C、macOS Swift、JVM JNI、AAR 内 Kotlin 和 6 个跨绑定测试通过。iOS 真机和模拟器目标已交叉编译链接。Android ARM64 AAR 通过 22 个 JNI 导出核对和 DEX 构建。移动端未在设备上运行。macOS x86_64 仅检查产物架构。Windows x64 本机缺少 MSVC 与 Windows SDK 链接库，需由 Windows CI 验证。

`sdk/simulate.ts` 使用两个原始作者、240 个文档键和一次并发写入。种子 7 的多来源运行注入断源和重复投递，结果与单来源逐项一致。该次在途预留与暂存合计峰值 12056 B，预算 12288 B，进程 RSS 高水位 23937024 B，重复 5065 B，重派 4096 B。虚拟时钟 78 ms，实测 1.87 ms。运行使用内存传输，进程 RSS 包含先执行的单源对照。这些数字不代表网络吞吐或线上加速比。
