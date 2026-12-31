Folio RC7 统一使用 Space。文件目录和 SQLite 数据库分别使用 `folio-file` 与 `folio-sqlite`。Markdown、代码、图片和其他附件由 File 统一处理。桌面 SDK 从 `@yee94/folio` 导入 `Folio`，通过 `Folio.file` 或 `Folio.sqlite` 操作数据源。

这是一次不向后兼容的发布。RC6 及更早版本的配置、空间元数据和邀请不能直接复用。请保留完整备份，在干净的数据副本上初始化新空间，通过 `request`、`invite` 和 `join` 重新授权。首次同步前检查可见文件的共享范围。SQLite 单表可用 `--tables notes --columns id,title` 只同步指定列，必须包含完整主键。

每个监听端口当前对应一个空间。在线撤销、自动密钥轮换和超大文件流式恢复尚未提供。未压缩批次和快照上限为 64 MiB，二进制编码会增加体积。Blood 0.0.28 的标准加密库尚未经生产安全审计，整体 100 倍性能门槛尚未达标。
