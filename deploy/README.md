# Folio Server 自托管部署指南

本目录提供 Folio 同步服务（`server/index.ts`）的容器镜像构建、Docker Compose 部署、安全运维与容器冒烟验证脚本。

## 1. 部署边界与默认安全姿态

- **仅交付同步服务**：默认只启动单个 `folio` 容器和持久化卷 `folio-data`，不提供管理网页，也不依赖 Tandem 或任何第三方发现/穿透服务。
- **非特权与只读根文件系统**：容器以非特权用户 `bun`（`uid=1000`）运行，启用 `read_only: true`、`cap_drop: [ALL]`、`no-new-privileges:true`，临时目录使用独立 `tmpfs`（`/tmp`），持久化数据目录为 `/data`（权限 `0700`）。
- **默认仅监听本机回环**：`deploy/compose.yaml` 默认仅将端口绑定到 `127.0.0.1:8080`，不直接暴露到公网网卡。
- **管理 API 默认关闭**：仅在显式挂载 `FOLIO_ADMIN_TOKEN_FILE` 时启用管理接口（`POST /v1/spaces`）；关闭管理配置后，已有空间的密文同步继续正常运行。
- **无运行时 npm 依赖**：镜像基于固定摘要的多架构 `oven/bun:1.5.0-slim`（支持 `linux/amd64`、`linux/arm64`），只拷贝 `server/` 与健康检查脚本 `deploy/healthcheck.ts`。

## 2. 构建镜像与离线导入

本仓库的 RC 流程将经过测试的容器镜像保存为私有 Release 附件。使用预构建镜像时，校验 `SHA256SUMS` 后运行 `docker load -i folio-server-$(uname -m).tar.gz`，在 `deploy/.env` 设置 `FOLIO_IMAGE=folio-server:ci`。下文 GHCR 路径用于自行构建、打标签和分发，不能假定已有公开镜像。

构建上下文必须为**仓库根目录**（`.`）：

```bash
# 标准单架构构建
docker build -f deploy/Dockerfile -t folio-server:0.1.0-rc.1 .

# 本机使用 Colima 时显式指定 --context colima（不修改全局 Docker 配置）
docker --context colima build -f deploy/Dockerfile -t folio-server:0.1.0-rc.1 .

# 双架构发布构建（CI / Buildx 环境，默认推送到私有仓库或导出归档）
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -f deploy/Dockerfile \
  --build-arg FOLIO_VERSION=0.1.0-rc.1 \
  --build-arg FOLIO_REVISION="$(git rev-parse --short HEAD)" \
  -t ghcr.io/yee94/folio-server:0.1.0-rc.1 \
  .
```

> 生产部署请通过 `FOLIO_IMAGE` 固定具体版本号或不可变摘要（例如 `ghcr.io/yee94/folio-server@sha256:...`），不要依赖 `:latest` 等浮动标签。

**私有镜像离线导入**（运行中的服务不依赖 GitHub / GHCR 授权）：

```bash
# 在可拉取镜像的机器导出
docker save ghcr.io/yee94/folio-server:0.1.0-rc.1 | gzip > folio-server-0.1.0-rc.1.tar.gz

# 在目标主机导入
gunzip -c folio-server-0.1.0-rc.1.tar.gz | docker load
```

## 3. 启动与日常运行（Docker Compose）

### 3.1 启动前检查

如果是已有实例的升级或重建，**先确认现有数据卷存在且非空**，并在 `deploy/.env` 中将 `FOLIO_REQUIRE_EXISTING_IDENTITY=1`，使服务在卷缺失或为空时直接拒绝启动，避免用空卷冒充恢复成功：

```bash
docker volume inspect folio-data
```

### 3.2 启动同步服务（管理 API 关闭）

```bash
cp deploy/.env.example deploy/.env
# 编辑 deploy/.env，将 FOLIO_IMAGE 改为固定的版本标签或 @sha256 摘要

# 使用预构建镜像启动
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d

# 或直接从本仓库源码构建并启动
docker compose --env-file deploy/.env -f deploy/compose.yaml -f deploy/compose.build.yaml up -d --build
```

查看健康状态：

```bash
docker compose -f deploy/compose.yaml ps
```

## 4. 临时开启管理 API 与空间开户

管理员通过临时挂载本地只读令牌文件启用管理 API；`deploy/compose.admin.yaml` 会将管理接口隔离在独立的本机回环端口 `127.0.0.1:8081`（`FOLIO_ADMIN_PORT=8081`），因此**即使管理会话开启期间，同步端口 `8080` 也不会路由任何管理方法**。开户完成后切回默认 Compose 文件关闭管理入口，数据同步不会中断。

### 4.1 生成管理员令牌文件

令牌不进入环境变量、不进命令行参数、不进 Git（`*.secret` 已被 `.gitignore` 忽略）：

```bash
openssl rand -hex 32 > deploy/folio-admin.secret
# Linux 主机将文件属主设为容器内的 bun 用户（uid 1000）并仅允许只读
sudo chown 1000:1000 deploy/folio-admin.secret
sudo chmod 0400 deploy/folio-admin.secret
```

### 4.2 临时开启管理会话

```bash
docker compose --env-file deploy/.env \
  -f deploy/compose.yaml \
  -f deploy/compose.admin.yaml \
  up -d
```

### 4.3 开通空间（示例）

管理员只需拿到空间令牌的 SHA-256 摘要（`tokenHash`），不需要也不应接触客户端内容加密密钥：

```bash
# 在可信客户端用已生成的配置计算空间令牌摘要，只将摘要交给管理员
TOKEN_HASH="$(bun -e 'console.log(new Bun.CryptoHasher("sha256").update((await Bun.file(process.argv[1]).json()).token).digest("hex"))' /private/path/config.json)"

# 管理员通过隔离的本机管理端口 127.0.0.1:8081 开户（mode 可选: hosted | journal | peer）
# space 与 mode 必须和客户端配置相同
printf 'Authorization: Bearer %s\n' "$(tr -d '\r\n' < deploy/folio-admin.secret)" | \
curl -fsS -X POST http://127.0.0.1:8081/v1/spaces \
  -H @- \
  -H "Content-Type: application/json" \
  -d "{
    \"space\": \"notes_primary\",
    \"tokenHash\": \"${TOKEN_HASH}\",
    \"mode\": \"hosted\",
    \"maxBytes\": 1073741824
  }"
```

### 4.4 关闭常驻管理入口

开户或配额调整完成后移除管理 overlay。Compose 可能短暂重建容器，`/data` 持久化数据保留。

```bash
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d
# 如不再保留本机令牌文件，可安全清理
rm -f deploy/folio-admin.secret
```

## 5. 两种网络接入示例

公网与私网复用同一服务实例、同一账号与同一密文存储。更换访问地址时客户端应先核对同一服务指纹，私网不可达时不得静默回退公网。

### 方式 A：公网 HTTPS 反向代理（仅转发同步入口）

- 必须使用有效证书的 HTTPS（禁止跳过证书校验）。
- 仅转发同步与公开健康路径（`/healthz`、`/readyz`、`/v1/info` 以及 `/v1/spaces/{space}/status`、`/v1/spaces/{space}/blocks`、`/v1/spaces/{space}/blocks/{id}`），**禁止**在公网入口暴露或转发任何管理接口（`/v1/admin/*`、`/v1/spaces`、`/v1/spaces/{space}`、`/v1/spaces/{space}/purge`）。

**Caddy 示例**：

```caddyfile
sync.example.com {
    @sync {
        path /healthz /readyz /v1/info /v1/spaces/*/status /v1/spaces/*/blocks /v1/spaces/*/blocks/*
    }
    handle @sync {
        reverse_proxy 127.0.0.1:8080
    }
    handle {
        respond 403
    }
}
```

**Nginx 示例**：

```nginx
server {
    listen 443 ssl http2;
    server_name sync.example.com;

    ssl_certificate     /etc/letsencrypt/live/sync.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/sync.example.com/privkey.pem;

    # 仅允许同步与公开探针路径，默认拒绝其余路径（含全部管理接口）
    location ~ ^/(healthz|readyz|v1/info|v1/spaces/[A-Za-z0-9_-]+/(status|blocks(/[a-f0-9]{64})?))$ {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 64m;
    }

    location / {
        return 403;
    }
}
```

### 方式 B：家庭内网或已有私网（局域网 / WireGuard / Tailscale / 已有 Tandem 私网）

- 不需要向公网开放任何端口，也不需要在 Folio 内管理第二套组网。
- 将已有私网的 HTTPS / 受信任 TLS 入口或内网反向代理转发到主机 `127.0.0.1:8080`；若仅在受信任局域网接口监听，可通过覆盖端口映射绑定到具体内网 IP（例如 `192.168.1.10:8080:8080`），同时仍需依赖 Folio 自身空间鉴权与端到端加密。
- 注意：**不能仅凭来源是回环地址就信任管理操作**，私网转发可能复用回环端口；因此日常运行请保持 `FOLIO_ADMIN_TOKEN_FILE` 未挂载状态。

## 6. 备份与恢复演练

> 备份归档包含服务端控制数据、授权记录与获准托管（`hosted`）的密文块，不包含用户私钥；`journal` 与 `peer` 空间的恢复边界以 [003 存储模式与恢复来源](../specs/003-存储模式与恢复来源.md) 为准。备份包需加密并独立保管。

### 6.1 一致性备份

```bash
# 1. 停止服务以获得一致性切点
docker compose -f deploy/compose.yaml stop folio

# 2. 导出持久化卷 /data
BACKUP_FILE="folio-data-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
docker run --rm \
  -v folio-data:/data:ro \
  -v "$PWD":/backup \
  debian:bookworm-slim \
  tar -czf "/backup/${BACKUP_FILE}" -C /data .

# 3. 恢复服务运行
docker compose -f deploy/compose.yaml start folio
```

### 6.2 隔离恢复演练

先在独立测试卷中验证恢复包可读、服务健康且原有密文块可被授权端下载解密，再用于生产迁移：

```bash
docker volume create folio-data-restore-test
docker run --rm \
  -v folio-data-restore-test:/data \
  -v "$PWD":/backup:ro \
  debian:bookworm-slim \
  sh -ec 'tar -xzf "/backup/'"${BACKUP_FILE}"'" -C /data && chown -R 1000:1000 /data && chmod 0700 /data'

FOLIO_DATA_VOLUME=folio-data-restore-test \
FOLIO_BIND_PORT=18080 \
docker compose --env-file deploy/.env -f deploy/compose.yaml -p folio-restore-test up -d

# 验证完成后清理隔离演练资源
docker compose -f deploy/compose.yaml -p folio-restore-test down
docker volume rm folio-data-restore-test
```

## 7. 升级与回滚

1. **升级前**：固定新镜像摘要，核对存储格式兼容性，并先执行第 6 节的备份与隔离恢复验证。
2. **升级**：更新 `deploy/.env` 中的 `FOLIO_IMAGE` 为新摘要后执行 `docker compose --env-file deploy/.env -f deploy/compose.yaml up -d`，确认容器 `healthy` 且已有空间可读写。
3. **回滚**：
   - 格式兼容时：将 `FOLIO_IMAGE` 切回旧镜像摘要并重启容器。
   - 格式不兼容时：先停止写入，核对升级后新增写入的处理方案，再从升级前备份恢复数据卷，切勿无提示丢弃已确认数据。

## 8. 容器冒烟测试与 CI 调用

`deploy/smoke.ts`（及入口包装脚本 `deploy/smoke.sh`）针对 `CONTRACT.md` 与 `specs/002` 执行真实容器端到端验收，包含：

1. 从仓库根目录使用 `deploy/Dockerfile` 构建镜像；
2. 以加固参数（`--read-only`、`--cap-drop=ALL`、`no-new-privileges`、独立 `/tmp` tmpfs、隔离临时卷、随机回环端口）启动容器，验证非 root UID 与内建 `HEALTHCHECK` 就绪；
3. 验证管理 API 未鉴权/错令牌拒绝，以及通过 `FOLIO_ADMIN_TOKEN_FILE` 开通隔离空间；
4. 验证双端密文块上传/下载、SHA-256 校验拒绝篡改、未鉴权拒绝、跨空间隔离与确定性插入顺序；
5. 删除容器并保留数据卷，以**关闭管理 API** 的方式重建新容器，验证管理接口已停用而第二端仍可完整读取重建前的数据；
6. 校验两轮容器日志均未泄露管理员令牌或空间令牌（E12），并在 `finally` 中清理全部临时容器、卷、密钥文件与临时镜像。

### 精确调用命令

- **CI 标准调用**（在仓库根目录执行，使用默认 Docker daemon）：
  ```bash
  bun deploy/smoke.ts
  ```
  或使用预构建镜像（例如 CI 构建多架构镜像并 `--load` 后）：
  ```bash
  FOLIO_IMAGE="ghcr.io/yee94/folio-server:ci-${GITHUB_SHA}" FOLIO_SKIP_BUILD=1 bun deploy/smoke.ts
  ```
  （亦可通过 `bash deploy/smoke.sh` 调用，参数与环境变量一致。）

- **本机 macOS Colima 调用**（不修改全局 Docker context）：
  ```bash
  DOCKER_CONTEXT=colima bun deploy/smoke.ts
  ```

- **部署配置与健康检查单元测试**（不依赖 Docker 或 `server/index.ts`）：
  ```bash
  bun test deploy/deploy.test.ts
  ```
