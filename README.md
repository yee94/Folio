# Folio

Folio 是一套无界面离线同步库。两个命令行程序分别用 Blood 实现，共用因果合并、签名、加密和传输逻辑。两者都可以独立下载安装，运行不需要 Bun、Node 或 Blood 编译器。

## 选择一个 CLI

从[私有 Release](https://github.com/yee94/Folio/releases)下载对应平台的单独压缩包，核对 `SHA256SUMS` 后解压。每包包含一个原生可执行文件和操作示例。Windows 命令带 `.exe` 后缀。

| 场景 | 独立包 | 使用指南 |
| --- | --- | --- |
| 笔记目录 | `folio-markdown-<平台>-<架构>.tar.gz` | [Markdown 双端同步](cli/markdown/README.md) |
| 已有 SQLite 数据库 | `folio-sqlite-<平台>-<架构>.tar.gz` | [SQLite 双端同步](cli/sqlite/README.md) |

从源码构建使用 [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28)。两个包可以任选一个构建。SQLite 需要系统开发库，Linux 可安装 `libsqlite3-dev`。目录交换无外部命令依赖，`--server` 调用系统 `curl`。

```sh
bash scripts/build-cli.sh markdown
./build/folio-markdown help

bash scripts/build-cli.sh sqlite
./build/folio-sqlite help
```

**请先使用数据副本。** RC2 已有设备应从旧程序导出邀请，再在空目录或已建表的空库中用 `init --join` 新建独立身份。新程序可读取旧版邀请和签名密文，但不会复用旧元数据库。配对时仅经可信加密渠道交付邀请，核对对方公钥后再执行 `trust`。每一轮 `sync` 都可能传播删除。

## 嵌入式 SDK 和可选服务

| 使用方式 | 发布附件 | 入口 |
| --- | --- | --- |
| macOS arm64、Linux x64、Windows x64 | `folio-darwin-arm64.tar.gz`、`folio-linux-x86_64.tar.gz`、`folio-windows-x64.tar.gz` | Bun 参考宿主和 C ABI |
| iOS 17.4+、Apple Silicon | `folio-apple-arm64.tar.gz` | [XCFramework 和 Swift 源码](bindings/README.md) |
| Android arm64-v8a，API 28+ | `Folio.aar` | [Kotlin 接入](bindings/android/README.md)，Kotlin 2.0 宿主请使用 RC2 或更高版本 |
| Linux amd64、arm64 自托管 | `folio-server-x86_64.tar.gz`、`folio-server-aarch64.tar.gz` | [Docker 离线导入](deploy/README.md) |

移动端交付操作合并、实例事务和分块读取。文件访问、传输、密钥托管和应用生命周期由宿主实现。Markdown 和 SQLite 的开箱即用示例运行于桌面 Bun 宿主。

## 开始使用

从[私有发布页](https://github.com/yee94/Folio/releases)下载匹配平台的压缩包并核对 `SHA256SUMS`，解压后在目录内运行。预编译包需要 Bun 1.5.0，使用时无需 Blood 编译器。自行从源码构建还需要 [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28)。

```sh
export PATH="$HOME/.blood/bin:$PATH"
bun run build
bun test integration
```

运行 `bun cli/main.ts help` 查看命令。示例在临时目录生成两个独立写入身份，交换目录里只保存密文。请在同一个终端依次执行。

### 同步两个 Markdown 目录

```sh
demo=$(mktemp -d)
mkdir "$demo/a" "$demo/b"
printf '# Folio\n\n第一篇笔记\n' > "$demo/a/note.md"
bun cli/main.ts init "$demo/a.json" notes markdown "$demo/a"
bun cli/main.ts invite "$demo/a.json" "$demo/invite.secret"
bun cli/main.ts init "$demo/b.json" notes markdown "$demo/b" --join "$demo/invite.secret" > "$demo/b.pub"
bun cli/main.ts trust "$demo/a.json" "$demo/b.pub"
bun cli/main.ts sync "$demo/a.json" "$demo/exchange"
bun cli/main.ts sync "$demo/b.json" "$demo/exchange"
cmp "$demo/a/note.md" "$demo/b/note.md"
```

在 B 编辑后，再分别运行 B、A 的 `sync`。每次调用执行一轮同步。跨机时通过可信加密渠道把 `invite.secret` 交给 B，在 B 上运行 `init --join` 并将生成的 `b.pub` 交回 A 核对，再执行 `trust`。邀请文件含空间密钥和令牌，持有者可解密空间内容，配对后删除。不要把邀请放入交换目录或发送源配置。每份写入身份只能由一个实例持有。

### 同步两份 SQLite 数据库

示例依赖系统 `sqlite3` 工具。两端预先建立相同表结构。`keys` 是稳定业务键，`columns` 必须包含全部键。只同步声明的列，`local_note` 留在本机。

```sh
demo=$(mktemp -d)
sqlite3 "$demo/a.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT NOT NULL, local_note TEXT);'
sqlite3 "$demo/b.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT NOT NULL, local_note TEXT);'
sqlite3 "$demo/a.db" "INSERT INTO notes VALUES('n1','Folio','local only');"
printf '%s\n' '[{"name":"notes","keys":["id"],"columns":["id","title"]}]' > "$demo/tables.json"
bun cli/main.ts init "$demo/a.json" records sqlite "$demo/a.db" "$demo/tables.json"
bun cli/main.ts invite "$demo/a.json" "$demo/invite.secret"
bun cli/main.ts init "$demo/b.json" records sqlite "$demo/b.db" "$demo/tables.json" --join "$demo/invite.secret" > "$demo/b.pub"
bun cli/main.ts trust "$demo/a.json" "$demo/b.pub"
bun cli/main.ts sync "$demo/a.json" "$demo/exchange"
bun cli/main.ts sync "$demo/b.json" "$demo/exchange"
sqlite3 "$demo/b.db" 'SELECT * FROM notes;'
```

预期输出 `n1|Folio|`。删除和更新也会传播。不要让两个不同的同步工具同时改写同一数据集。

### 以 TypeScript 宿主为例

```ts
import { Replica, generateIdentity, generateKey } from './sdk'
import { MarkdownAdapter } from './adapters/markdown'
import { directory, sync } from './sdk/sync'

// 首次创建后由宿主安全保存密钥与写入身份，后续重用。
const identity = generateIdentity()
const key = generateKey()
const notes = new Replica({
  scope: 'notes', mode: 'peer', file: './private/metadata.db',
  identity, key, writers: [], adapter: new MarkdownAdapter('./notes'),
})
try {
  await sync(notes, directory('./transfer/notes'))
} finally {
  notes.close()
}
```

宿主预先创建上述目录。其他写入者必须在 `writers` 中显式登记公钥。自定义适配器实现 [Adapter](sdk/types.ts)，自定义通信实现 [Exchange](sdk/sync.ts)。同步可能执行文件扫描和本地数据库操作，嵌入时应在独立工作线程调用。原生接口见 [folio.h](core/folio.h)。

### 冲突与恢复

- 用 `status CONFIG` 查询连续进度、冲突数和是否有待恢复的写入。`sent` 只表示本轮已交付的块数，`peerApplied: unknown` 表示没有接收端的应用证明。`missing` 非零时先补齐前驱，CLI 返回状态码 2。
- `conflicts CONFIG` 返回对象键和分支 ID。SDK 的 `conflicts()` 另含分支内容。保存选择为 JSON 文件，字段为 `key`、当前完整 `branches` 列表和 `value`。Markdown 的值是完整正文，SQLite 使用适配器编码后的整条记录，`null` 表示删除。`resolve CONFIG DECISION_JSON` 提交新操作，下轮同步传播裁决。
- `sync CONFIG DIRECTORY --snapshot` 发布加密快照，返回其哈希。新建空目标用 `sync CONFIG DIRECTORY --bootstrap HASH` 安装指定基线并补尾部。已有数据的目标会拒绝直接恢复。快照和操作都必须来自可信写入者。
- 配置文件包含私钥、空间密钥和访问令牌。原生 CLI 的 `CONFIG.folio/` 含明文状态、进度及待发记录。二者放在私有目录，随业务数据一起做一致性备份。不要在写入身份不变时删除或回滚元数据。

## 可选的自托管服务

参见 [Docker 部署](deploy/README.md)。服务只需运行 Bun 容器。公网使用由部署方提供的 HTTPS 反向代理，私网可经已有网络访问。Folio 不要求 Tandem，也不提供组网或任意端口中继。

CLI 配置默认 `peer`。使用服务器时在两端 `init` 都传入相同的 `--hosted URL` 或 `--journal URL`。`hosted` 可发布快照，`journal` 仅托管增量，不能单独保证新机恢复。管理入口应仅限本机。客户端和管理员同机时，可用 `provision CONFIG ADMIN_TOKEN_FILE http://127.0.0.1:8081` 初始化空间。异机时只交付令牌摘要，按部署指南开户。普通设备调用 `sync CONFIG --server`。严禁把管理令牌放进设备配置或上传客户端私钥。Agent 说明见 [同步](skills/folio/SKILL.md) 与 [部署](skills/folio-deploy/SKILL.md)。

## 本版限制

- 宿主使用批量扫描和本地写入意图，业务库与元数据库之间没有分布式事务。外部编辑器并发写入时请先备份。Markdown 以相对路径识别文件，改名和编辑并发需要人工核对。
- SDK 以 1 MiB 为单位传输大型密文快照。同一清单重复下载时会复用本机已验证块。生成与恢复仍需在内存里处理完整快照，未压缩批次或快照上限 64 MiB，实际可用大小还受内存与服务限额约束。尚未完成超大库流式恢复、历史裁剪、冷热分区或自动快照选择。同步时会列举块索引。
- 设备公钥列表由宿主管理。配置中的空间访问令牌是共享凭据，当前 CLI 未提供完整账号审批、在线密钥轮换或模式迁移。仅在互信设备和隔离测试数据上使用。
- 原生库提供合并原语。原生 CLI 使用 Blood 0.0.28 的标准加密库，尚未经过生产安全审计。TypeScript SDK 和可选服务仍使用 Bun。尚未验证真实 Runmark、Yuri 产品接入。CI 候选包不代表所有平台和性能规格达标。

## 规格与验收

用 `blood test` 运行原生单测。构建两个 CLI 后，执行 `python3 scripts/test_native.py` 在空 PATH 下进行三端同步测试。`python3 scripts/verify-readme.py` 执行两个包的示例。运行 `python3 scripts/test-native-hosted.py` 前先本地构建 `folio-server:ci` 镜像。脚本会创建两个测试空间，在服务重启后验证第二端恢复，最后移除测试容器和卷。

[缩比基准报告](benchmarks/results/baseline.md) 记录 10 轮配对测量、原始耗时和置信区间。该报告使用内核测试与回环网络探针，无法推断真实公网端到端倍数。完整命令见 [benchmarks](benchmarks/README.md)。

[同步模型](specs/001-离线同步与空间隔离.md) · [独立部署](specs/002-独立部署与管理及Agent接入.md) · [存储模式](specs/003-存储模式与恢复来源.md) · [原生 ABI](specs/004-跨语言嵌入接口.md) · [性能门槛](specs/005-性能极限与最终验收.md)
