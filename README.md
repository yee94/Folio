# Folio

Folio 在多台设备之间同步文件目录和 SQLite 数据库。设备可以离线编辑，重新连接后交换签名、加密的增量。两台设备可以直连，也可以通过共享目录或自托管服务异步交换数据。

桌面端可直接使用原生 CLI，也可在应用中调用 Space SDK。移动端提供嵌入式核心库。Folio 不带图形界面，设备发现、组网和穿透交给已有网络工具。

[下载预发布版](https://github.com/yee94/Folio/releases) · [双端示例](#两台设备快速跑通) · [直连与 Tandem](#直连与-tandem) · [部署服务](deploy/README.md) · [SDK](#桌面-sdk-与跨平台嵌入)

> [!WARNING]
> **删除会同步到其他设备。** 当前版本仅供试用，请先备份并用副本验证。RC6 及更早版本的空间元数据和邀请不能直接复用。

## 选择工具与获取方式

一个同步空间（Space）对应一个目录或数据库。两个 CLI 都是由 Blood 编译的独立程序，运行时无需安装 Bun、Node.js 或 Blood。

| 场景 | 工具 | 独立发布包 | 详细指南 |
| --- | --- | --- | --- |
| 笔记、代码、配置、图片、PDF 等可见普通文件目录 | `folio-file` | `folio-file-<平台>-<架构>.tar.gz` | [文件双端同步](cli/file/README.md) |
| 已有 SQLite 业务数据库（按表与主键行级同步） | `folio-sqlite` | `folio-sqlite-<平台>-<架构>.tar.gz` | [SQLite 双端同步](cli/sqlite/README.md) |

从 [Releases](https://github.com/yee94/Folio/releases) 选择 `darwin-arm64`、`linux-x86_64` 或 `windows-x86_64`，核对 `SHA256SUMS` 后解压。Windows 程序带 `.exe` 后缀。SQLite 工具使用系统 SQLite 库。

- **File** 递归同步可见普通文件。隐藏项、符号链接、数据库及其日志等会被[排除](cli/file/README.md#文件与冲突)。空目录、权限和扩展属性不参与同步。
- **SQLite** 按主键同步记录。两端先建好兼容的表。省略 `--tables` 会选中全部普通业务表，任何选中表缺少显式主键都会导致初始化失败。

## 两台设备快速跑通

在 macOS 或 Linux 解压 `folio-file` 后，进入程序所在目录运行下面的命令。`a` 和 `b` 模拟两台设备，`exchange` 只中转密文。最后两次 `cmp` 无输出即表示文本和二进制文件都已逐字节同步。

```sh
(
set -eu
demo=$(mktemp -d)
trap 'rm -rf "$demo"' EXIT
mkdir "$demo/a" "$demo/b" "$demo/exchange"
printf 'hello\n' > "$demo/a/README"
printf '\000\377\001' > "$demo/a/picture.bin"

./folio-file init "$demo/a" --exchange "$demo/exchange"
key=$(./folio-file request "$demo/b")
./folio-file invite "$demo/a" "$key" "$demo/b.folio-invite"
./folio-file join "$demo/b" "$demo/b.folio-invite" --exchange "$demo/exchange"

./folio-file sync "$demo/a"
./folio-file sync "$demo/b" --progress
cmp "$demo/a/README" "$demo/b/README"
cmp "$demo/a/picture.bin" "$demo/b/picture.bin"
)
```

每次 `sync` 只交换一轮。B 修改文件后先同步 B，再同步 A。两端都要持续同步时，各自运行 `watch SOURCE`。

SQLite 的配对方式相同。假设 `a.db` 中的 `notes` 表以 `id` 为主键，下面只同步 `id` 和 `title`。成员从邀请继承列映射。未选列需要允许空值或带有默认值，完整示例见 [SQLite 双端同步](cli/sqlite/README.md)。

```sh
mkdir -p ./exchange
./folio-sqlite init a.db --tables notes --columns id,title --exchange ./exchange
```

## 设备授权与密钥保管

创建空间的设备是所有者。每台新设备只需向所有者申请一次，之后可与其他成员直接同步。`devices SOURCE` 在所有者端列出已签发的公钥，不代表设备在线。

```mermaid
sequenceDiagram
    participant A as 所有者 A
    participant B as 新设备 B
    participant C as 已有成员 C
    B->>B: request 在本机生成身份
    B->>A: 提交公钥供核对
    A->>B: invite 签发并安全交付邀请文件
    B->>B: join 加入空间
    B->>C: 提交成员凭证
    C-->>B: 验证后双向交换加密增量
```

- **邀请** 包含解密密钥和访问令牌。通过可信加密渠道单独交付 `.folio-invite`，不要放入同步目录、共享目录或代码仓库。
- **备份** 需要同时保存业务数据和 `目录/.folio/` 或 `数据库路径.folio/`。其中含设备私钥与明文恢复状态。新设备应独立申请身份，不可复制另一台设备的元数据。

## 传输方式与存储模式

初始化（`init`）或加入（`join`）空间时可绑定默认同步目标，之后直接执行 `sync SOURCE` 即可按已保存目标同步，也可在 `sync` 时临时传入对端地址或交换目录。

| 方式 | 初始化参数 | 外部依赖 | 快照与空端恢复 | 适用场景与存储边界 |
| --- | --- | --- | --- | --- |
| 直连与 Tandem（`peer`） | 默认或 `--peer HOST:PORT` | 无 | 仅传增量 | 设备在局域网或 Tandem 等私网内直接交换签名增量 |
| 目录交换 | `--exchange DIR` | 无 | 支持 | 通过 U 盘、共享目录或网盘同步目录离线中转密文块 |
| 完整托管（`hosted`） | `--hosted URL` | 系统 `curl` | 支持 | 服务端持久保存增量、快照与分块，无 TTL 淘汰，超配额拒绝写入 |
| 自托管增量日志（`journal`） | `--journal URL` | 系统 `curl` | 不支持快照 | 服务端仅暂存增量，默认 7 天过期或满额 FIFO 淘汰，不能单独保证新机恢复 |

### 直连与 Tandem

两端先完成上面的公钥核验和邀请交付。以下命令假设 `folio-file` 已加入 `PATH`，A 已初始化 `~/Notes`，B 已在自己的 `~/Notes` 执行 `request`，尚未执行 `join`。

**设备 A** 在本机回环地址监听。只有已验证的连接才会触发本地扫描。

```sh
folio-file listen ~/Notes 127.0.0.1:9090
```

**设备 B** 通过 Tandem 访问 A。两台设备需要事先完成组网并开启系统域名解析，示例中 A 的设备名为 `macmini`。

```sh
folio-file join ~/Notes b.folio-invite --peer macmini.tandem:9090
folio-file sync ~/Notes --progress
```

在可信局域网直接连接时，把 A 的监听地址和 B 的 `--peer` 地址都换成 A 的局域网地址，例如 `192.168.1.10:9090`。需要持续同步时让 A 保持监听，B 运行 `folio-file watch ~/Notes`。

直连模式下每个监听端口当前仅服务一个 Space。若某台设备曾通过快照恢复且本地缺少早期历史块，则无法向全新设备提供完整历史，新设备需先从相同快照基线恢复，或连接保有完整历史的设备。

### 自托管服务（可选）

如果两台设备不常同时在线，可以在常开机器上运行 `folio-server`。从 [Releases](https://github.com/yee94/Folio/releases) 下载 `folio-host-<平台>-<架构>.tar.gz`，或按 [Docker 部署指南](deploy/README.md) 导入镜像。服务使用系统 SQLite，客户端通过系统 `curl` 访问 HTTP(S)。

默认监听 `127.0.0.1:8080`，管理 API 默认关闭。在已准备好私密管理令牌文件的主机上，可临时开启独立的本机管理端口。下面假设 `admin.token` 存放在同步目录外，且仅服务运行用户可读。

```sh
FOLIO_DIR=./data FOLIO_ADMIN_PORT=8081 FOLIO_ADMIN_TOKEN_FILE=./admin.token ./folio-server
```

另开终端，在同一主机上为新的目录空间开户。示例中的 HTTPS 地址需替换为指向同步端口的实际服务地址。成员加入时也要指定 `--hosted URL`。

```sh
mkdir -p ~/SharedNotes
folio-file init ~/SharedNotes --hosted https://sync.example.com
folio-file provision ~/SharedNotes ./admin.token http://127.0.0.1:8081
```

开户后移除管理令牌挂载和管理端口配置，重启服务。公网 HTTPS 反向代理只转发同步与健康检查路径，**不要转发管理端口**。异机开户见 [管理 CLI 文档](cli/admin/README.md)。

## 合并、冲突与恢复

### 自动合并与二进制处理

`folio-file` 按内容识别 UTF-8 与带 BOM 的 UTF-16 LE/BE 文本，保留原有编码与换行符，互不重叠的并发修改按行自动三方合并；UTF-8 JSON 对象还支持按顶层字段合并。图片、PDF、压缩包等其他格式按原始字节同步，不做有损转换。

单个未压缩操作批次与单个快照的上限均为 64 MiB。二进制文件经 Base64 编码后体积会增加约三分之一，请避免将大型媒体库一次性导入同一 Space。

### 冲突排查与裁决

同一路径或记录出现无法自动合并的并发修改（包含二进制文件并发编辑、删除与修改并发）时，Folio 不会按时间戳静默覆盖。当前可见版本由确定性规则选出，删除与修改并发时原路径文件可能暂时消失。在文件模式下，每个未删除的并发分支都会归档到 `.folio/space.folio/conflicts/<actor>-<seq>/原相对路径`，归档副本不会自动清理。

```sh
folio-file status ~/Notes
folio-file conflicts ~/Notes
folio-file resolve ~/Notes --keep 图片.png ACTOR:SEQ
folio-file sync ~/Notes
```

需要查看冲突分支的具体内容时可为 `conflicts` 加上 `--values`，该选项仅应在私有终端使用。

### 快照恢复与缺失前驱

在 `hosted` 或目录交换模式下，可用 `sync SOURCE --snapshot` 发布加密快照（密文超过 1 MiB 时自动按 1 MiB 分块，重试会复用本地已校验分块），空目标使用 `sync SOURCE --bootstrap HASH` 恢复并追平后续增量。

若目录或服务同步的 `sync` 输出中 `missing` 非零（此时 `sync` 返回退出码 `2`），说明当前缺少因果前驱块，需先从包含完整前驱的来源同步补齐。输出中的 `peerApplied` 固定为 `unknown`，确认对端是否已落盘应用需在对端检查状态。

## 可观察性与带宽控制

### 同步进度事件

在 `sync` 命令末尾加上 `--progress`，CLI 会向 `stderr` 逐行输出 v1 JSON 进度事件（含当前阶段、估算百分比、已收发密文字节、本次生效的 `limitKiB`、预计剩余时间与终态），`stdout` 保持原有结果 JSON。改为 `--progress-items` 可额外包含文件相对路径或 SQLite 记录键，因主键可能含敏感数据，请避免将其写入公共日志。所有进度事件仅在本地输出，不会发往服务端，完整字段约定见 [同步进度事件 v1](sdk/progress.md)。

### 带宽限速

带宽上限按设备、按 Space 独立保存在本地，不随邀请或数据传播。单位为 KiB/s（1024 字节/秒），默认 `0` 表示不限速，非零值接受 `64` 到 `16384` 的整数。

```sh
folio-file bandwidth ~/Notes 512      # 限制本机该空间为 512 KiB/s
folio-sqlite bandwidth app.db 1024    # 限制本机该空间为 1 MiB/s
folio-file bandwidth ~/Notes          # 查询当前设置
folio-file bandwidth ~/Notes 0        # 恢复不限速
```

`init` 与 `join` 也支持 `--limit-kib N`。修改成功后在下一次同步或新连接生效，`watch` 和 `listen` 无需重启。可以在同步中保存新设置，当前传输仍沿用原速率。

- **直连与 Tandem** 握手时双方协商取较小的非零值，双方发送均按该速率限速。
- **HTTP(S) 托管服务** 上传与下载按本机配置双向限速，连续小块同样按实际字节计时。若长期使用低速传输大块数据，请核对反向代理的请求超时设置。
- **多空间与目录交换** 多个 Space 并行同步时速率叠加。目录交换直接读写文件系统（包括挂载到本地的网络目录），不受此限速设置约束。

## 桌面 SDK 与跨平台嵌入

### 桌面 TypeScript Space API

从本地源码或桌面发布包引入 `@yee94/folio`。SDK 通过调用原生可执行程序提供 `Folio.file` 与 `Folio.sqlite` 统一接口，共享 `create`、`request`、`join`、`open`、`sync`、`watch`、`observe`、`setBandwidth`、`snapshot`、`restore` 等能力。建议通过 `executable` 传入可信原生二进制的绝对路径（省略时从 `PATH` 查找），完整用例见 [Space SDK 测试](scripts/test-space-sdk.ts)。

```ts
import { Folio } from '@yee94/folio'

const space = await Folio.file.open('/Users/me/Notes')
const unsubscribe = space.observe((event) => {
  console.log(event.stage, event.percent, event.limitKiB, event.etaMs)
})
try {
  await space.setBandwidth(512)
  await space.sync()
} finally {
  unsubscribe()
  space.close()
}
```

### 各平台嵌入产物

桌面 Space API 会启动原生 CLI 子进程。需要进程内集成时，可通过版本化 C ABI 嵌入 Blood `folio_core` 核心库。

| 目标平台 | 发布附件 | 交付内容与入口 |
| --- | --- | --- |
| macOS arm64、Linux x64、Windows x64 | `folio-darwin-arm64.tar.gz`、`folio-linux-x86_64.tar.gz`、`folio-windows-x64.tar.gz` | 桌面动态库 C ABI、原生 CLI 与 Bun 参考宿主 |
| iOS 17.4+、Apple Silicon | `folio-apple-arm64.tar.gz` | [FolioCore.xcframework 与 Swift 源码](bindings/README.md) |
| Android arm64-v8a（API 28+） | `Folio.aar` | [Kotlin 绑定与 AAR 接入指南](bindings/android/README.md) |
| macOS / Linux / Windows 自托管 | `folio-host-<平台>-<架构>.tar.gz` | [Blood 服务端与管理命令](server/README.md) |
| Linux amd64 / arm64 容器 | `folio-server-x86_64.tar.gz`、`folio-server-aarch64.tar.gz` | [Docker 离线导入与 Compose 部署](deploy/README.md) |

移动端绑定库仅提供确定性操作合并、实例事务与分块读取原语，文件读写、网络传输、密钥托管与应用生命周期由宿主应用自行实现。

## 当前限制与验收状态

- 原生加密使用 Blood 0.0.28 标准库，尚未经独立安全审计。空间访问令牌为共享凭据，暂不支持在线撤销成员或自动轮换密钥。
- 业务数据和同步元数据分别写入，无法跨两者保证原子提交。文件按相对路径识别，改名会产生删除和新增，同时编辑时可能需要人工处理。
- [缩比基准](benchmarks/results/baseline.md) 不能代表真实公网表现。项目仍未达到[全部可比场景快于最快有效对照 100 倍](specs/005-性能极限与最终验收.md)的验收目标。

## 源码构建、测试与文档索引

源码构建需要 [Blood 0.0.28](https://github.com/anomalyco/blood/releases/tag/v0.0.28)。构建 SQLite CLI 与服务端还需系统 SQLite 开发库（Linux 可安装 `libsqlite3-dev`），TypeScript 测试使用 Bun 1.5.0。以下验证还需要 Python 3.12+、`curl` 和 `sqlite3` 命令。

```sh
# 按需构建原生 CLI 与服务端
bash scripts/build-cli.sh file
bash scripts/build-cli.sh sqlite
bash scripts/build-server.sh

# 原生静态检查、Lint 与单元测试
blood check && blood lint && blood test

# 服务端、独立打包、限速、README 示例与 TypeScript SDK 验证
python3 scripts/test_server.py
python3 scripts/package-cli.py
python3 scripts/test_bandwidth.py
python3 scripts/verify-readme.py
bun run build && bun test --timeout 30000 core/ crypto/ sdk/ adapters/ integration/
bun scripts/test-space-sdk.ts
```

还可按需运行 `python3 scripts/test_native.py`（空 `PATH` 三端同步）、`python3 scripts/test_spaces.py`（五端授权与直连），或在本地构建 `folio-server:ci` 容器镜像后执行 `python3 scripts/test-native-hosted.py` 验证服务重启与第二端恢复。完整基准运行说明见 [benchmarks/README.md](benchmarks/README.md)。

| 分类 | 文档链接 |
| --- | --- |
| CLI 与进度事件 | [文件 CLI](cli/file/README.md) · [SQLite CLI](cli/sqlite/README.md) · [同步进度事件 v1](sdk/progress.md) |
| 跨语言与移动端接入 | [C / Swift / 桌面绑定](bindings/README.md) · [Android Kotlin AAR](bindings/android/README.md) · [Space SDK 测试](scripts/test-space-sdk.ts) |
| 自托管与 Agent 接入 | [服务端接口](server/README.md) · [管理 CLI](cli/admin/README.md) · [Docker 部署](deploy/README.md) · [Agent 同步技能](skills/folio/SKILL.md) · [Agent 部署技能](skills/folio-deploy/SKILL.md) |
| 规格与基准 | [001 离线同步与空间隔离](specs/001-离线同步与空间隔离.md) · [002 独立部署与管理](specs/002-独立部署与管理及Agent接入.md) · [003 存储模式与恢复来源](specs/003-存储模式与恢复来源.md) · [004 跨语言嵌入接口](specs/004-跨语言嵌入接口.md) · [005 性能极限与最终验收](specs/005-性能极限与最终验收.md) · [缩比基准报告](benchmarks/results/baseline.md) |
