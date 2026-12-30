Folio 无界面同步候选版。面向测试副本，包含 Blood 合并核心、Bun 宿主、Markdown 与 SQLite 适配器、加密交换和可选自托管服务。RC2 将 Android 构建固定到 Gradle 8.11.1 内置的 Kotlin 2.0.20，解决 RC1 在 Kotlin 2.0 宿主上的元数据版本不兼容。

下载匹配平台的附件，使用 `SHA256SUMS` 校验。桌面包解压后从包目录执行 `bun test integration`，然后使用 README 中的两个示例。Bun 版本为 1.5.0。源码构建使用 Blood 0.0.28。Android 使用 `Folio.aar`，Apple 包提供 XCFramework 和 Swift 封装。`folio-server-*` 为离线 Docker 镜像，通过 `docker load -i` 导入。

本次为预发布。尚未通过五端完整验收和 100 倍性能门槛。请使用数据副本，保留原始数据和设备密钥备份。不要将管理入口暴露到公网。已知限制见 README。
