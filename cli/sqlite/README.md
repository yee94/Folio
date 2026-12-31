# folio-sqlite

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
