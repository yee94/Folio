# Folio

Folio 是一套无界面离线同步库。新空间以目录或 SQLite 数据库作为操作入口。Blood 原生工具可以独立下载安装，运行不需要 Bun、Node 或 Blood 编译器。

## 选择一个 CLI

从[私有 Release](https://github.com/yee94/Folio/releases)下载对应平台的单独压缩包，核对 `SHA256SUMS` 后解压。每包包含一个原生可执行文件和操作示例。Windows 命令带 `.exe` 后缀。

| 场景 | 独立包 | 使用指南 |
| --- | --- | --- |
| 文件目录、笔记、图片和附件 | `folio-file-<平台>-<架构>.tar.gz` | [文件双端同步](cli/file/README.md) |
| 已有 SQLite 数据库 | `folio-sqlite-<平台>-<架构>.tar.gz` | [SQLite 双端同步](cli/sqlite/README.md) |

从源码构建使用 [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28)。可以按需构建。SQLite 需要系统开发库，Linux 可安装 `libsqlite3-dev`。目录交换无外部命令依赖，`--server` 调用系统 `curl`。

```sh
bash scripts/build-cli.sh file
./build/folio-file help

bash scripts/build-cli.sh sqlite
./build/folio-sqlite help
```

**请先使用数据副本。** `folio-file` 递归同步可见普通文件，包括代码、配置、图片、PDF 等。RC7 采用新的空间格式，旧配置、元数据和邀请不能直接复用。请备份后用干净的数据副本创建空间，重新邀请设备。所有模式都会传播删除。

## 五台设备如何加入同一个空间

1. 所有者 A 在已有目录上运行 `folio-file init ~/Notes`。
2. B 在本机空目录执行 `folio-file request ~/Notes`，将输出的设备公钥交给 A 核对。
3. A 执行 `folio-file invite ~/Notes PUBLIC_KEY b.folio-invite`，通过可信加密渠道把邀请交给 B。文件含空间密钥，不能放进同步目录。设备私钥留在本地。
4. A 运行 `folio-file listen ~/Notes 127.0.0.1:9090`。通过 Tandem 系统解析访问时，B 可运行 `folio-file join ~/Notes b.folio-invite --peer macmini.tandem:9090`。局域网直连时，两端改用 A 的局域网 IP。只在可信网络开放监听。
5. B 执行 `folio-file sync ~/Notes --progress` 或 `folio-file watch ~/Notes`。C、D、E 分别重复第 2 至 5 步。每台新设备只需要所有者签发一次成员凭证，成员之间可以直接同步。`devices` 在所有者端列出已签发的公钥，不反映在线状态。

SQLite 可用 `folio-sqlite init runmark.db --tables projects,sessions` 自动读取主键。单表只同步指定列时用 `--tables notes --columns id,title`，必须包含所有主键列，后续以数据库路径替代目录。新 CLI 的元数据放在 `目录/.folio/` 或 `数据库路径.folio/`。目录含私钥和明文恢复状态，请一并私密备份，避免复制同一身份到多台设备。

## 嵌入式 SDK 和可选服务

| 使用方式 | 发布附件 | 入口 |
| --- | --- | --- |
| macOS arm64、Linux x64、Windows x64 | `folio-darwin-arm64.tar.gz`、`folio-linux-x86_64.tar.gz`、`folio-windows-x64.tar.gz` | Bun 参考宿主和 C ABI |
| macOS arm64、Linux x64、Windows x64 | `folio-host-darwin-arm64.tar.gz`、`folio-host-linux-x86_64.tar.gz`、`folio-host-windows-x86_64.tar.gz` | Blood 服务端与管理命令 |
| iOS 17.4+、Apple Silicon | `folio-apple-arm64.tar.gz` | [XCFramework 和 Swift 源码](bindings/README.md) |
| Android arm64-v8a，API 28+ | `Folio.aar` | [Kotlin 接入](bindings/android/README.md)，Kotlin 2.0 宿主请使用 RC2 或更高版本 |
| Linux amd64、arm64 自托管 | `folio-server-x86_64.tar.gz`、`folio-server-aarch64.tar.gz` | [Docker 离线导入](deploy/README.md) |

移动端交付操作合并、实例事务和分块读取。文件访问、传输、密钥托管和应用生命周期由宿主实现。文件和 SQLite 示例可直接运行原生 CLI。

### 桌面 Space API

`@yee94/folio` 调用对应的原生程序。通过 `executable` 传入可信二进制的绝对路径，默认在 PATH 查找。`Folio.file` 与 `Folio.sqlite` 共享 `create`、`request`、`join`、`open`，调用示例见 [SDK 测试](scripts/test-space-sdk.ts)。

```ts
import { Folio } from '@yee94/folio'
const space = await Folio.file.open('/Users/me/Notes')
const unsubscribe = space.observe(event => console.log(event.percent, event.etaMs))
try { await space.sync() } finally { unsubscribe(); space.close() }
```

### 冲突与恢复

- 用 `status SOURCE` 查看待应用写入和冲突数。`missing` 非零时先补齐前驱，CLI 返回状态码 2。`peerApplied: unknown` 表示仍需在对端核实应用结果。
- 用 `conflicts SOURCE` 查看键和分支 ID。仅在私有终端使用 `--values`。选定后执行 `resolve SOURCE --keep KEY BRANCH`，再次同步传播裁决。
- 在完整托管或交换目录模式用 `sync SOURCE --snapshot` 发布加密快照。空目标用 `sync SOURCE --bootstrap HASH` 恢复并补齐后续增量。

## 限制同步带宽

默认不限速。每台设备独立设置每个 Space 的网络上限，单位为 KiB/s（1024 字节/秒）。`0` 关闭限速，非零值接受 64 到 16384 的整数。以下示例将笔记限制为 512 KiB/s，数据库限制为 1 MiB/s。

```bash
folio-file bandwidth ~/Notes 512
folio-sqlite bandwidth runmark.db 1024
folio-file bandwidth ~/Notes
folio-file bandwidth ~/Notes 0
```

`init` 和 `join` 也接受 `--limit-kib 512`。设置保存在本地，不随邀请或数据传播。更新成功后下一轮同步或下一次接入生效，`watch` 和 `listen` 无需重启。正在同步时修改可能返回 `busy`，可在本轮结束后重试。

直连含 Tandem，双方协商取较小的非零值，上传与下载都按此值发送。HTTP(S) 在本机限制每次传输，连续小块也按实际字节计时。上限针对应用层平均传输速率，短时突发和协议开销会造成差异。多个 Space 并行时速率可以叠加。目录交换按文件系统读写，包括挂载到本地的网络目录，不受此设置限制。

```ts
await space.setBandwidth(512)
const { limitKiB } = await space.status()
await space.setBandwidth(0)
```

## GUI 与宿主集成

在 `sync` 命令末尾加 `--progress`，从 stderr 逐行读取 JSON 事件。需要显示文件相对路径或 SQLite 记录键时改用 `--progress-items`。TypeScript 宿主通过 `space.observe(onProgress)` 订阅。[同步进度事件 v1](sdk/progress.md) 列出阶段、总体进度、预计剩余时间、传输方式与终态。

## 可选的自托管服务

[服务端与管理命令](server/README.md) 都由 Blood 编译。下载 `folio-host-平台-架构.tar.gz` 或按 [Docker 部署](deploy/README.md) 导入镜像。服务使用系统 SQLite，管理命令调用 curl。两者都无需 Bun。

```bash
bash scripts/build-server.sh
FOLIO_DIR=./data ./build/folio-server
```

默认监听 `127.0.0.1:8080`，管理 API 默认关闭。公网使用由部署方提供的 HTTPS 反向代理，私网可经已有网络访问。Folio 不要求 Tandem，也不提供组网或任意端口中继。

CLI 配置默认 `peer`。使用服务器时在所有者 `init` 和成员 `join` 时选择同一服务的 `--hosted URL` 或 `--journal URL`。`hosted` 可发布快照，`journal` 仅托管增量，不能单独保证新机恢复。管理入口应仅限本机。客户端和管理员同机时，可用 `provision SOURCE ADMIN_TOKEN_FILE http://127.0.0.1:8081` 初始化空间。异机时只交付令牌摘要，按部署指南开户。普通设备调用 `sync SOURCE --server`。严禁把管理令牌放进设备配置或上传客户端私钥。Agent 说明见 [同步](skills/folio/SKILL.md) 与 [部署](skills/folio-deploy/SKILL.md)。

## 本版限制

- 宿主使用批量扫描和本地写入意图，业务库与元数据库之间没有分布式事务。外部编辑器并发写入时请先备份。文件以相对路径识别文件，改名和编辑并发需要人工核对。
- SDK 以 1 MiB 为单位传输大型密文快照。同一清单重复下载时会复用本机已验证块。生成与恢复仍需在内存里处理完整快照，未压缩批次或快照上限 64 MiB，实际可用大小还受内存与服务限额约束。尚未完成超大库流式恢复、历史裁剪、冷热分区或自动快照选择。同步时会列举块索引。
- 新空间的所有者签发成员凭证。当前每个监听端口服务一个空间，尚无在线撤销和跨空间共享监听。配置中的空间访问令牌是共享凭据，当前 CLI 未提供完整账号审批、在线密钥轮换或模式迁移。仅在互信设备和隔离测试数据上使用。
- 原生库提供合并原语。原生 CLI 使用 Blood 0.0.28 的标准加密库，尚未经过生产安全审计。TypeScript 参考宿主仍使用 Bun。尚未验证真实 Runmark、Yuri 产品接入。CI 候选包不代表所有平台和性能规格达标。

## 规格与验收

用 `blood test` 运行原生单测。构建所有 CLI 后，执行 `python3 scripts/test_native.py` 在空 PATH 下进行三端同步测试。`python3 scripts/verify-readme.py` 执行独立包示例，`python3 scripts/test_spaces.py` 验证五端授权与直连。运行 `python3 scripts/test-native-hosted.py` 前先本地构建 `folio-server:ci` 镜像。脚本会创建独立测试空间，在服务重启后验证第二端恢复，最后移除测试容器和卷。

[缩比基准报告](benchmarks/results/baseline.md) 记录 10 轮配对测量、原始耗时和置信区间。该报告使用内核测试与回环网络探针，无法推断真实公网端到端倍数。完整命令见 [benchmarks](benchmarks/README.md)。

[同步模型](specs/001-离线同步与空间隔离.md) · [独立部署](specs/002-独立部署与管理及Agent接入.md) · [存储模式](specs/003-存储模式与恢复来源.md) · [原生 ABI](specs/004-跨语言嵌入接口.md) · [性能门槛](specs/005-性能极限与最终验收.md)
