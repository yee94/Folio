Folio RC3 将 Markdown 和 SQLite 拆成两个独立 Blood 命令行包。按平台下载 `folio-markdown-*` 或 `folio-sqlite-*`，校验 `SHA256SUMS` 后解压运行。每包只有一个程序和对应的 README。无需 Bun、Node 或 Blood 编译器。SQLite 使用系统库，远端服务模式调用系统 curl。

旧设备请用 RC2 导出邀请，以新身份在空目录或预建空表的数据库中恢复。保留旧进度和原数据。同步格式兼容，元数据存储不同。请先在数据副本上试用，Blood 0.0.28 的标准加密库尚未经生产安全审计。

另附嵌入式 SDK、Apple XCFramework、Android AAR 和两种架构的 Docker 服务镜像。Bun 仍用于独立的 TypeScript 宿主和服务。整体 100 倍性能门槛尚未达标。
