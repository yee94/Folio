# Folio

**中文** | [English](README.en.md)

**Folio 是用 [Blood](https://github.com/anomalyco/blood) 编写的跨平台离线同步 SDK。** 应用可以在 macOS、Linux、Windows、iOS 和 Android 上嵌入同一套原生核心，合并多台设备对业务数据的修改。Android AAR 仅 **251 KiB**，本机内核批处理实测 **31.8 万次操作/秒**。

[下载](https://github.com/yee94/Folio/releases) · [底层 SDK](#底层-sdk) · [性能实测](#性能实测) · [包大小](#包大小) · [Markdown](#markdown) · [SQLite](#sqlite)

![Blood 编写的 Folio Core SDK 提供合并、版本向量和事务。Markdown 和 SQLite 是上层适配器的使用示例，自定义业务数据可通过 C ABI、Swift 或 Kotlin 接入同一核心。](assets/folio-architecture.webp)

## 底层 SDK

- **自定义数据模型**　把应用设置、收藏夹或任务映射成键和操作。每个同步空间独立维护状态和版本向量。
- **离线编辑与冲突处理**　操作携带设备标识、序号和依赖关系。各端收到相同的有效操作后得到一致结果，同时保留并发版本，供应用裁决。
- **进程内集成**　通过 [C ABI v1](core/folio.h)、[Swift](bindings/swift/Sources/Folio/Folio.swift) 或 [Kotlin](bindings/android/kotlin/dev/yee94/folio/Folio.kt) 调用同一个 `folio_core`。应用可以暂存一批操作，分块读取合并结果，再提交或放弃，无需常驻服务。

例如，编辑器可以用 `editor.theme` 表示主题设置。下面用 Swift 在空副本中应用笔记本发出的第一次修改。

```swift
import Folio

let replica = try FolioInstance(scope: "preferences")
defer { replica.close() }
let changes = """
[{"scope":"preferences","actor":"laptop","seq":1,"deps":{},
  "key":"editor.theme","kind":"put","value":"dark"}]
"""
_ = try replica.submitBatch(changes)
let result = try replica.readResult()
try replica.commit()
let state = try replica.readState()
```

`result` 是待提交的合并结果。应用保存 `state` 后，下次可用 `FolioInstance(stateJSON:)` 恢复。接入底层 SDK 时，持久化、设备身份、操作序号、密钥和网络传输由应用管理。[C 示例](bindings/c/folio_example.c) · [各平台接入指南](bindings/README.md)

## 桌面 SDK 与适配器

Folio 提供两个开箱即用的适配器。**File** 处理 Markdown、代码、图片等普通文件，**SQLite** 按主键处理记录并支持选列。两者都提供设备配对、加密传输和持续同步命令。使用其他存储格式时，可以直接把业务变更映射为底层 SDK 的操作。

桌面应用可从源码或桌面包引入 `@yee94/folio`。以下示例打开已配对的目录，调用 `PATH` 中的 `folio-file` 同步一次。数据库用 `Folio.sqlite.open()`。

```ts
import { Folio } from '@yee94/folio'

const space = await Folio.file.open('/Users/me/Notes')
try {
  await space.sync()
} finally {
  space.close()
}
```

[TypeScript 示例](scripts/test-space-sdk.ts) · [C / Swift](bindings/README.md) · [Android / Kotlin](bindings/android/README.md) · [进度事件](sdk/progress.md)

## 性能实测

**完整同步耗时**　在 Apple M4 Pro、64 GiB 内存上使用 RC8 发布包，两个本地副本通过目录交换加密改动。每项运行 10 轮，取中位数。从 A 启动 `sync` 计时到 B 的 `sync` 写入完成，包含两次进程启动。配对和结果校验单独执行，每轮都核对 B 的全部数据。

| 场景 | 首次同步 | 修改一项后同步 |
| --- | ---: | ---: |
| 100 篇 Markdown，每篇 1 KiB | 660.5 ms | 70.1 ms |
| 1,000 条 SQLite 记录，每条正文 100 字节 | 69.6 ms | 60.4 ms |

将两个 CLI 放入 `PATH` 后，运行 `python3 benchmarks/cli_roundtrip.py` [复现实验](benchmarks/cli_roundtrip.py)。跨设备同步还需计入实际网络耗时。

**内核性能**　[基准报告](benchmarks/results/baseline.md) 使用提交 `33469d8`，在 M4 Pro 上由 Bun 1.5.0 调用 Blood 核心，运行 10 轮，未计磁盘和网络 I/O。

| 场景 | 实测结果 |
| --- | ---: |
| 批量编码、解码并应用 1,000 次操作 | 中位数 3.142 ms，318,282 次/秒 |
| 两个副本间处理 125 次混合变更 | 中位数 0.857 ms |
| 单次变更，100 B 或 4 KiB | P95 为 0.041 ms |

## 包大小

以下为 [RC8 发布附件](https://github.com/yee94/Folio/releases/tag/v0.1.0-rc.8) 的压缩下载大小。桌面综合包包含原生库、CLI 和参考宿主。Apple 包包含 XCFramework 和 Swift 源码。

| 平台 | SDK 综合包 | File CLI | SQLite CLI | 服务端与管理工具 |
| --- | ---: | ---: | ---: | ---: |
| macOS arm64 | 3.60 MiB | 0.96 MiB | 0.98 MiB | 0.99 MiB |
| Linux x64 | 3.84 MiB | 1.04 MiB | 1.06 MiB | 1.05 MiB |
| Windows x64 | 3.98 MiB | 1.07 MiB | 1.10 MiB | 1.11 MiB |
| iOS / macOS arm64 | 1.79 MiB | — | — | — |
| Android arm64-v8a | 251 KiB | — | — | — |

## 两个使用示例

下面分别用两个现成适配器同步 Markdown 笔记和 SQLite 记录。两种场景都支持直连、共享目录和自托管服务。

### Markdown

从 [Releases](https://github.com/yee94/Folio/releases) 下载 `folio-file-<平台>.tar.gz`，用 `SHA256SUMS` 核对后解压。苹果芯片 Mac 选 `darwin-arm64`，Linux x64 选 `linux-x86_64`，Windows x64 选 `windows-x86_64`。CLI 可独立运行，无需 Node.js 或 Bun。

> **删除也会同步。** 请先用副本试用。RC6 及更早版本的元数据和邀请需要重新创建。

在 macOS 或 Linux 上进入 `folio-file` 所在目录，复制整段运行。`a`、`b` 模拟两台电脑，`exchange` 存放加密改动。脚本在临时目录里创建一篇笔记，传给 B，再把 B 的回复传回 A。

```sh
(
set -eu
demo=$(mktemp -d)
trap 'rm -rf "$demo"' EXIT
mkdir "$demo/a" "$demo/b" "$demo/exchange"
printf 'Hello from A\n' > "$demo/a/Notes.md"

./folio-file init "$demo/a" --exchange "$demo/exchange"
key=$(./folio-file request "$demo/b")
./folio-file invite "$demo/a" "$key" "$demo/b.folio-invite"
./folio-file join "$demo/b" "$demo/b.folio-invite" --exchange "$demo/exchange"

./folio-file sync "$demo/a"
./folio-file sync "$demo/b"
printf 'Hello from B\n' >> "$demo/b/Notes.md"
./folio-file sync "$demo/b"
./folio-file sync "$demo/a"
cat "$demo/a/Notes.md"
)
```

看到最后两行，就说明笔记已往返同步。脚本退出后会清理临时目录。

```text
Hello from A
Hello from B
```

### SQLite

下载并解压 `folio-sqlite-<平台>.tar.gz`。在装有 SQLite 库和 `sqlite3` 命令的 macOS 或 Linux 上，进入程序目录运行以下示例。A 只共享 `id` 和 `title`，备注 `local_note` 留在本机。

```sh
(
set -eu
demo=$(mktemp -d)
trap 'rm -rf "$demo"' EXIT
mkdir "$demo/exchange"
for db in a b; do
  sqlite3 "$demo/$db.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT, local_note TEXT);'
done
sqlite3 "$demo/a.db" "INSERT INTO notes VALUES('n1','Folio','local only');"

./folio-sqlite init "$demo/a.db" --tables notes --columns id,title --exchange "$demo/exchange"
key=$(./folio-sqlite request "$demo/b.db")
./folio-sqlite invite "$demo/a.db" "$key" "$demo/b.folio-invite"
./folio-sqlite join "$demo/b.db" "$demo/b.folio-invite" --exchange "$demo/exchange"
./folio-sqlite sync "$demo/a.db"
./folio-sqlite sync "$demo/b.db"
sqlite3 "$demo/b.db" 'SELECT * FROM notes;'
)
```

最后一行应为 `n1|Folio|`。第三列为空，说明 B 收到了标题，本地备注没有传过去。B 从邀请中继承列选择。

所有主键列都要选中，未选列需允许空值或有默认值。省略 `--tables` 会选中全部普通业务表。[完整建表与查询示例](cli/sqlite/README.md)

## 两台电脑直连

假设 A 已有 `~/Notes`，B 要加入。两端都把 `folio-file` 放进 `PATH`，将示例中的 `192.168.1.10` 换成 A 的局域网 IP。每个目录或数据库对应一个同步空间，每台新设备只需配对一次。

**1. A 创建空间，B 生成公钥。** 在各自的终端运行对应命令。B 把输出的公钥发给 A。

```sh
# A
folio-file init ~/Notes
```

```sh
# B
mkdir -p ~/Notes
folio-file request ~/Notes
```

**2. A 核对公钥，签发邀请并保持监听。** 将 `PUBLIC_KEY` 替换为 B 的公钥。邀请内含密钥，请通过可信加密渠道发给 B，存放在同步目录之外。

```sh
folio-file invite ~/Notes PUBLIC_KEY ~/b.folio-invite
folio-file listen ~/Notes 192.168.1.10:9090
```

**3. B 把邀请保存到家目录，加入并同步。** `sync` 只交换一轮。打开 B 的 `~/Notes` 核对文件，之后让 A 保持监听，B 运行 `folio-file watch ~/Notes` 即可持续双向同步。

```sh
folio-file join ~/Notes ~/b.folio-invite --peer 192.168.1.10:9090
folio-file sync ~/Notes --progress
```

### 两台电脑不在同一个局域网怎么办？

| 使用场景 | 配置方法 |
| --- | --- |
| 已通过 [Tandem](https://github.com/yee94/tandem) 组网并开启系统解析 | A 监听 `127.0.0.1:9090`，B 用 `--peer macmini.tandem:9090`，把 `macmini` 换成 A 的设备名 |
| 有网盘、共享盘或 U 盘 | 像上面的本机示例一样，`init` 和 `join` 各加 `--exchange DIR`，指向同一交换目录。写入端先 `sync`，另一端等密文到齐后再 `sync` |
| 设备经常错开上线 | [部署 folio-server 并开户](deploy/README.md)，两端分别在 `init` 和 `join` 加 `--hosted https://sync.example.com`，换成自己的地址。两端都可运行 `watch` |

## 使用前须知

- **文件范围**　同步可见普通文件，跳过隐藏项、符号链接和数据库等。文本不同位置的改动可自动合并，图片、PDF 按原始字节同步。[文件规则](cli/file/README.md)
- **冲突**　运行 `folio-file conflicts ~/Notes` 查看分支。确认要保留的版本后，用 `folio-file resolve ~/Notes --keep Notes.md ACTOR:SEQ` 选定，再运行 `sync`。
- **备份**　数据与 `~/Notes/.folio/` 或 `app.db.folio/` 一起备份。元数据含私钥，请勿复制到另一台设备作为新身份。
- **限制**　单个未压缩批次和快照各限 64 MiB。当前不支持在线撤销成员或自动轮换密钥，加密实现尚未经独立安全审计。

[快照恢复、限速与构建指南](REFERENCE.md) · [服务端](server/README.md) · [管理工具](cli/admin/README.md) · [基准测试](benchmarks/README.md)
