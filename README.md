# Folio

**中文** | [English](README.en.md)

**Folio 让多台设备离线编辑同一份笔记或应用数据，联网后双向同步改动。** 用 `folio-file` 同步目录里的文件，用 `folio-sqlite` 按主键同步数据库里的记录。可以直接运行命令行工具，也可以把同步能力嵌入自己的应用。

![两台电脑可直连，也可通过共享目录或自托管服务交换加密改动。Notes.md 和 app.db 分别同步。](assets/folio-sync.webp)

[下载预发布版](https://github.com/yee94/Folio/releases) · [两台电脑直连](#两台电脑直连) · [同步 SQLite](#同步-sqlite) · [接入应用](#接入应用) · [完整参考](REFERENCE.md)

## 先在一台电脑上试试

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

## 同步 SQLite

下载 `folio-sqlite-<平台>.tar.gz`，确保系统有 SQLite 库。两端先创建兼容的表。例如 `notes(id TEXT PRIMARY KEY, title TEXT, local_note TEXT)`，只想共享标题，保留本地备注，可以在 A 上这样创建空间。

```sh
folio-sqlite init app.db --tables notes --columns id,title
```

沿用上面的直连步骤，从 B 的 `request` 开始，把 `folio-file` 换成 `folio-sqlite`，`~/Notes` 换成各自的数据库路径。B 从邀请继承列选择。同步后在 B 查询 `SELECT * FROM notes`，新记录会带上 `id` 和 `title`，`local_note` 留空。

所有主键列都要选中，未选列需允许空值或有默认值。省略 `--tables` 会选中全部普通业务表。[完整建表与查询示例](cli/sqlite/README.md)

## 接入应用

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

移动端提供合并、事务与分块读取能力。宿主应用负责文件读写、网络传输、密钥保管和生命周期。

## 使用前须知

- **文件范围**　同步可见普通文件，跳过隐藏项、符号链接和数据库等。文本不同位置的改动可自动合并，图片、PDF 按原始字节同步。[文件规则](cli/file/README.md)
- **冲突**　运行 `folio-file conflicts ~/Notes` 查看分支。确认要保留的版本后，用 `folio-file resolve ~/Notes --keep Notes.md ACTOR:SEQ` 选定，再运行 `sync`。
- **备份**　数据与 `~/Notes/.folio/` 或 `app.db.folio/` 一起备份。元数据含私钥，请勿复制到另一台设备作为新身份。
- **限制**　单个未压缩批次和快照各限 64 MiB。当前不支持在线撤销成员或自动轮换密钥，加密实现尚未经独立安全审计。

[快照恢复、限速与构建指南](REFERENCE.md) · [服务端](server/README.md) · [管理工具](cli/admin/README.md) · [基准测试](benchmarks/README.md)
