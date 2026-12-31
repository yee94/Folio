# folio-file

一个目录就是一个 Space。将目录与 `.folio` 一起备份，使用其他设备时通过 `request` 和 `join` 获取独立身份。请先在副本上验证，删除会传播到其他设备。

## 两端通过目录交换

下面用临时目录模拟两台设备。实际使用时，B 将 `request` 输出的公钥发给 A，A 确认公钥后通过可信加密渠道将邀请文件交给 B。邀请只授权对应公钥签名，但包含空间解密密钥和令牌，不能放入共享目录或提交到仓库。

```sh
demo=$(mktemp -d)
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
```

## 直连和 Tandem

`folio-file bandwidth ~/Notes 512` 将本机该空间的网络传输限制为 512 KiB/s。省略数值查询，设为 `0` 恢复默认不限速。`init`、`join` 也支持 `--limit-kib N`。非零值为 64–16384 的整数，下一次连接生效。直连双方取较小非零值，HTTP(S) 上传和下载按本地设置限速，目录交换不限制。

在 A 上用 `folio-file init ~/Notes` 创建空间。在 B 上执行 `folio-file request ~/Notes`，再由 A 签发邀请。A 运行 `folio-file listen ~/Notes 127.0.0.1:9090`。B 通过 `folio-file join ~/Notes b.folio-invite --peer macmini.tandem:9090` 保存对端地址。需要 Tandem 已启用系统域名解析，也可用端口映射后的回环地址。局域网直连时 A 绑定具体局域网 IP，B 使用同一地址。仅在可信网络开放监听。

执行 `folio-file sync ~/Notes` 完成一次双向交换，或使用 `folio-file watch ~/Notes` 循环同步。监听端每次接到已验证的连接才扫描目录。可用 `sync ~/Notes --peer HOST:PORT` 临时指定对端。直连传递签名增量，使用快照恢复后缺少历史块的设备不能为新设备提供完整历史，需先从相同基线恢复或选择有完整历史的设备。

## 文件与冲突

- 递归处理普通文件。跳过隐藏项、符号链接、`.folio`、`.folio-invite`、数据库和日志后缀（`.db`、`.sqlite`、`.sqlite3`、`-wal`、`-shm`、`-journal`）。请逐个确认业务目录中的可见文件均可共享。空目录、权限、扩展属性不参与同步。
- 按内容识别 UTF-8 和带 BOM 的 UTF-16 LE/BE。文本保留换行和编码，独立修改按行三方合并。UTF-8 JSON 对象也可以按顶层属性合并。其他格式按字节保留，图片、视频、压缩包不做有损转换。文件改名按删除和新增处理。
- 同一路径的冲突不会按时间覆盖。当前可见版本由引擎确定，删除并发修改时原路径可以消失。每个未删除分支都会保存在 `.folio/space.folio/conflicts/<actor>-<seq>/原相对路径`。`folio-file conflicts ~/Notes` 查看分支，`folio-file resolve ~/Notes --keep 图片.png ACTOR:SEQ` 选择保留的版本，再次同步传播决定。已归档的副本不会自动删除。
- 单个未压缩操作批次和快照上限 64 MiB，二进制编码会增加约三分之一体积。请避免将大型媒体库一次性导入。`--progress` 输出逐行事件，`--progress-items` 额外包含相对路径。

## 自托管服务

两端分别在 `init` 和 `join` 时选择 `--hosted URL` 或 `--journal URL`。所有者执行 `folio-file provision ~/Notes ADMIN_TOKEN_FILE http://127.0.0.1:8081`，然后双方执行 `sync ~/Notes`。完整托管或目录交换支持 `sync ~/Notes --snapshot`，空端用 `sync ~/Notes --bootstrap HASH` 恢复。
