Folio 0.1.0 提供嵌入式增量复制协议 `folio.replication/1` 和新版托管服务。原生 ABI v1.1 向后兼容 v1.0。

- **F1 增量事务**：新增 `folio_submit_delta`、`folio_restore_delta`、`folio_read_key` 与 `FOLIO_CAP_DELTA_TX`，仅对改动键维护候选覆盖层并只编码变化键，提交/放弃均为 O(|changed|)，避免全状态复制与全量编码。
- **F2 宿主事务与五端绑定**：提供 Bun 原生绑定 `sdk/replication.ts`（含 `bun:sqlite` 单事务参考宿主与崩溃恢复）、C11、Swift/XCFramework、Android JNI/Kotlin v1.1 扩展与能力协商（旧 v1.0 库缺能力明确返回 `FOLIO_ERR_UNSUPPORTED`）。
- **F3 分区交换与 F4 身份权限**：新增无套接字流式交换状态机（`folio_exchange_*`）、`folio_covers` 与原生 Ed25519 授权/信封验签（`folio_auth_sign`、`folio_auth_verify`），支持帧长前置校验、代次/撤权校验与只读局部视图防误回执。
- **F5 流式快照与裁剪**：新增 `folio_checkpoint_*` 分块导入导出、切点冻结、逐块 SHA-256 与签名校验、删除屏障保留及受检裁剪。
- **托管服务**支持独立设备授权和撤销、固定切点分页、密文分段读取与检查点完整性核验。已有 v1 空间可继续使用，新建的 v2 空间只接受设备授权。
- File 和 SQLite CLI、空间 SDK（`Folio.file` / `Folio.sqlite`）以及设备和空间限速继续可用。

未压缩单批次与快照上限仍为 64 MiB。Blood 0.0.28 的标准加密库尚未经独立第三方安全审计。
