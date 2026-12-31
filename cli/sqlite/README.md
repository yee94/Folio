# folio-sqlite

## 以数据库为入口

`folio-sqlite init runmark.db --tables projects,sessions` 自动读取表结构和主键顺序，选择表的所有普通列。省略 `--tables` 将选择所有普通业务表，无主键表会导致初始化失败。选择前请核对隐私列、主键跨设备唯一性与外键关系。数据库和 `runmark.db.folio/` 一起备份。另一端先建好兼容表结构，不复制原设备的元数据。

1. B 运行 `folio-sqlite request other.db`，将公钥交给 A。
2. A 核对后运行 `folio-sqlite invite runmark.db PUBLIC_KEY b.folio-invite`，通过可信加密渠道交付该文件。邀请包含空间密钥。
3. A 执行 `folio-sqlite listen runmark.db 127.0.0.1:9090`。两端已加入 Tandem 且启用系统解析时，B 可用 `folio-sqlite join other.db b.folio-invite --peer macmini.tandem:9090` 加入。局域网直连时将监听地址及对端地址换成 A 的局域网 IP。
4. B 执行 `folio-sqlite sync other.db --progress` 或 `folio-sqlite watch other.db`。目录交换和服务器模式也可以在 `init` 和 `join` 末尾配置 `--exchange DIR`、`--hosted URL` 或 `--journal URL`。

## 单表列筛选

`--columns` 与单表 `--tables` 一起使用。所有主键列都必须选中，未选列需要允许空值或提供默认值。B 会从邀请取得映射，无需再指定列。示例需要系统 `sqlite3` 命令。

```sh
demo=$(mktemp -d)
mkdir "$demo/exchange"
sqlite3 "$demo/a.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT NOT NULL, local_note TEXT);'
sqlite3 "$demo/b.db" 'CREATE TABLE notes(id TEXT PRIMARY KEY, title TEXT NOT NULL, local_note TEXT);'
sqlite3 "$demo/a.db" "INSERT INTO notes VALUES('n1','Folio','local only');"
./folio-sqlite init "$demo/a.db" --tables notes --columns id,title --exchange "$demo/exchange"
key=$(./folio-sqlite request "$demo/b.db")
./folio-sqlite invite "$demo/a.db" "$key" "$demo/b.folio-invite"
./folio-sqlite join "$demo/b.db" "$demo/b.folio-invite" --exchange "$demo/exchange"
./folio-sqlite sync "$demo/a.db"
./folio-sqlite sync "$demo/b.db"
sqlite3 "$demo/b.db" 'SELECT * FROM notes;'
```

预期输出 `n1|Folio|`。删除也会传播，外键和触发器按目标数据库的定义执行。

## 远端与冲突

`folio-sqlite bandwidth runmark.db 1024` 将本机该空间的网络传输限制为 1 MiB/s。省略数值查询，设为 `0` 恢复默认不限速。`init`、`join` 也支持 `--limit-kib N`。非零值为 64–16384 的整数，下一次连接生效。直连双方取较小非零值，HTTP(S) 上传和下载按本地设置限速，目录交换不限制。

完整托管时用 `folio-sqlite provision runmark.db ADMIN_TOKEN_FILE http://127.0.0.1:8081` 在本机开户。用 `sync runmark.db --snapshot` 发布快照，在空库使用 `sync other.db --bootstrap HASH` 恢复。

`conflicts runmark.db` 列出记录键和分支 ID，`resolve runmark.db --keep KEY BRANCH` 选定版本。再次同步传播裁决。遇到 `missing` 非零，先补齐缺失前驱。
