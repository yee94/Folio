# folio-markdown

在 `sync` 命令末尾加 `--progress`，从 stderr 逐行读取 JSON 进度事件，stdout 仍返回最终结果。`--progress-items` 额外输出变更文件的相对路径。按 `runId` 和 `seq` 更新界面，`percent` 是总体估计，`etaMs` 为 `null` 时隐藏剩余时间。仅 `state=completed` 表示本轮同步完成。

Blood 原生 Markdown 同步命令。解压后直接运行 `./folio-markdown help`，Windows 使用 `folio-markdown.exe`。本地目录交换只使用系统库，远端同步需要系统 `curl`。源码构建命令为 `blood build markdown_cli.main --release -o folio-markdown`。

```sh
demo=$(mktemp -d)
mkdir "$demo/a" "$demo/b"
printf '# Folio\n\n第一篇笔记\n' > "$demo/a/note.md"
./folio-markdown init "$demo/a.json" notes "$demo/a"
./folio-markdown invite "$demo/a.json" "$demo/invite.secret"
./folio-markdown init "$demo/b.json" notes "$demo/b" --join "$demo/invite.secret" > "$demo/b.pub"
./folio-markdown trust "$demo/a.json" "$demo/b.pub"
./folio-markdown sync "$demo/a.json" "$demo/exchange"
./folio-markdown sync "$demo/b.json" "$demo/exchange"
cmp "$demo/a/note.md" "$demo/b/note.md"
```

每次命令只同步一轮。B 改动后先同步 B，再同步 A。可独立合并的行会自动合并。`conflicts CONFIG` 列出冲突键及分支，`resolve CONFIG DECISION_JSON` 接受相同的 `key`、`branches` 和选定的 `value`，值是整个 Markdown 文本，`null` 表示删除。裁决后再次同步。

邀请文件包含空间密钥，仅通过可信加密渠道交给新设备。配置及同名 `.folio` 目录保存在同步目录外，必须一起备份。RC2 已经使用的配置请从原设备导出新邀请，再用空目录加入。不要删除旧进度来复用身份。试用阶段请使用数据副本。

## 远端与冲突

两端 `init` 追加 `--hosted https://sync.example.com` 选择自托管服务，或 `--journal URL` 只托管增量。管理员在回环地址执行 `./folio-markdown provision CONFIG ADMIN_TOKEN_FILE http://127.0.0.1:8081`。同步时将交换目录参数替换为 `--server`。目录交换和完整托管支持 `sync CONFIG TARGET --snapshot` 生成快照，空目标使用 `sync CONFIG TARGET --bootstrap HASH` 从指定快照恢复。

默认 `conflicts CONFIG` 只列键和分支 ID。仅在可信终端使用 `conflicts CONFIG --values` 查看所有候选值。解决文件保留对应的 `key` 和完整 `branches`，从选定操作复制 `value`，删除则使用 `null`。运行 `resolve CONFIG DECISION_JSON` 并再次同步。`missing` 非零时需补齐缺失前驱，退出码为 2。
