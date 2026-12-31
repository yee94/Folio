# folio-sqlite

## 以数据库为入口

`folio-sqlite init runmark.db --tables projects,sessions` 自动读取表结构和主键顺序，选择表的所有普通列。省略 `--tables` 将选择所有普通业务表，无主键表会导致初始化失败。选择前请核对隐私列、主键跨设备唯一性与外键关系。数据库和 `runmark.db.folio/` 一起备份。另一端先建好兼容表结构，不复制原设备的元数据。

1. B 运行 `folio-sqlite request other.db`，将公钥交给 A。
2. A 核对后运行 `folio-sqlite invite runmark.db PUBLIC_KEY b.folio-invite`，通过可信加密渠道交付该文件。邀请包含空间密钥。
3. A 执行 `folio-sqlite listen runmark.db 127.0.0.1:9090`。两端已加入 Tandem 且启用系统解析时，B 可用 `folio-sqlite join other.db b.folio-invite --peer macmini.tandem:9090` 加入。局域网直连时将监听地址及对端地址换成 A 的局域网 IP。
4. B 执行 `folio-sqlite sync other.db --progress` 或 `folio-sqlite watch other.db`。目录交换和服务器模式也可以在 `init` 和 `join` 末尾配置 `--exchange DIR`、`--hosted URL` 或 `--journal URL`。

## 兼容旧配置与显式列映射

在 `sync` 命令末尾加 `--progress`，从 stderr 逐行读取 JSON 进度事件，stdout 仍返回最终结果。`--progress-items` 额外输出表名和编码后的主键，请保护这些信息。按 `runId` 和 `seq` 更新界面，`percent` 是总体估计，`etaMs` 为 `null` 时隐藏剩余时间。仅 `state=completed` 表示本轮同步完成。

Blood 原生 SQLite 同步命令。解压后直接运行 `./folio-sqlite help`，Windows 使用 `folio-sqlite.exe`。链接系统 SQLite，远端同步需要系统 `curl`。源码构建需 SQLite 开发头文件及库，在仓库根目录运行 `blood build sqlite_cli.main --release -o folio-sqlite`。

示例用系统 `sqlite3` 创建和查询数据。同步程序直接调用 SQLite 库。两端先建好相同表结构，`keys` 指定稳定业务键，`columns` 只选需要同步的列并包含全部键。

```sh
demo=$(mktemp -d)
sqlite3 "$demo/a.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT NOT NULL, local_note TEXT);'
sqlite3 "$demo/b.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT NOT NULL, local_note TEXT);'
sqlite3 "$demo/a.db" "INSERT INTO notes VALUES('n1','Folio','local only');"
printf '%s\n' '[{"name":"notes","keys":["id"],"columns":["id","title"]}]' > "$demo/tables.json"
./folio-sqlite init "$demo/a.json" records "$demo/a.db" "$demo/tables.json"
./folio-sqlite invite "$demo/a.json" "$demo/invite.secret"
./folio-sqlite init "$demo/b.json" records "$demo/b.db" "$demo/tables.json" --join "$demo/invite.secret" > "$demo/b.pub"
./folio-sqlite trust "$demo/a.json" "$demo/b.pub"
./folio-sqlite sync "$demo/a.json" "$demo/exchange"
./folio-sqlite sync "$demo/b.json" "$demo/exchange"
sqlite3 "$demo/b.db" 'SELECT * FROM notes;'
```

预期输出 `n1|Folio|`。每次命令只同步一轮。B 修改后先同步 B，再同步 A。不要选取含私密字段的列。删除也会传播，外键和触发器仍按目标数据库的定义执行。未选列需允许空值或有默认值。

邀请文件包含空间密钥，仅通过可信加密渠道交给新设备。配置及同名 `.folio` 目录保存在私有目录，必须一起备份。RC2 已经使用的配置请从原设备导出新邀请，再用空业务库加入。不要删除旧进度来复用身份。试用阶段请使用数据副本。

## 远端与冲突

两端 `init` 追加 `--hosted https://sync.example.com` 选择自托管服务，或 `--journal URL` 只托管增量。管理员在回环地址执行 `./folio-sqlite provision CONFIG ADMIN_TOKEN_FILE http://127.0.0.1:8081`。同步时将交换目录参数替换为 `--server`。目录交换和完整托管支持 `sync CONFIG TARGET --snapshot` 生成快照，空目标使用 `sync CONFIG TARGET --bootstrap HASH` 从指定快照恢复。

默认 `conflicts CONFIG` 只列键和分支 ID。仅在可信终端使用 `conflicts CONFIG --values` 查看所有候选值。解决文件保留对应的 `key` 和完整 `branches`，从选定操作复制 `value`，删除则使用 `null`。运行 `resolve CONFIG DECISION_JSON` 并再次同步。`missing` 非零时需补齐缺失前驱，退出码为 2。
