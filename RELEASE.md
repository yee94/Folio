Folio RC4 将自托管服务和管理工具改为 Blood 原生程序。校验 SHA256SUMS 后解压对应平台的 `folio-host-*`，其中包含 `folio-server`、`folio-admin` 和 README。`folio-server-*` 是 Docker 离线镜像。服务使用系统 SQLite，管理命令使用 curl。构建和运行服务均无需 Bun 或 Node。

从 RC3 升级时，停止旧服务，备份完整数据卷，沿用原目录并设置 `FOLIO_REQUIRE_EXISTING_IDENTITY=1`。确认 `/readyz` 返回原指纹后再恢复同步。HTTP v1 保持兼容。原有直接导入 `startServer` 的程序需改为启动独立进程。服务会在内存中缓冲单个块，建议限制大块并发传输。

Markdown 和 SQLite CLI 仍可独立下载。TypeScript 参考宿主保留 Bun。请先在数据副本上试用，Blood 0.0.28 的标准加密库尚未经生产安全审计，整体 100 倍性能门槛尚未达标。
