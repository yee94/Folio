Folio RC5 开放同步进度事件 v1。两个原生 CLI 在 `sync` 末尾添加 `--progress` 后，stderr 逐行输出 JSON，stdout 保留原有结果。TypeScript SDK 使用 `onProgress` 回调。事件包含阶段、当前动作、完成量、累计字节、总体估计百分比、预计剩余时间、存储模式和传输方式。

文件相对路径和 SQLite 记录键默认隐藏。仅在受信任的界面使用 `--progress-items` 或 `includeItems: true`。进度按阶段估算，估时不可用时 `etaMs` 为 `null`。该功能在客户端运行，无需升级服务或迁移数据卷。

Markdown 和 SQLite CLI 仍可独立下载。TypeScript 参考宿主保留 Bun。请先在数据副本上试用，Blood 0.0.28 的标准加密库尚未经生产安全审计，整体 100 倍性能门槛尚未达标。
