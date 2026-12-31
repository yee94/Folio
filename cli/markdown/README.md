# folio-markdown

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
