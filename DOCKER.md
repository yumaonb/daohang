# ARMv7 Docker 部署

仓库内提供的镜像目标仅为 `linux/arm/v7`，适用于玩客云等 32 位 ARMv7 设备。镜像内的 Go 程序已关闭 CGO，运行时不需要 Go 工具链；`web/` 资源在编译时嵌入二进制，运行阶段只保留程序、根证书和时区数据。

## 镜像内容与持久化边界

- 进入镜像的只有编译后的 `daohang` 二进制和最小运行依赖。`web/` 资源、`main.go`、`go.mod` 等源代码不会进入最终镜像。
- `.env`、`data/`、Git 历史、本地编译产物、日志和备份都不会进入镜像。`.env` 只作为 Compose 的环境变量来源，不挂载到容器内，密码哈希也不会被打进镜像层。
- `/app/data` 是唯一必须持久化的目录，保存 `navigation.json`、`navigation.js`、`config.json` 和 `sessions.json`。Compose 使用命名卷 `daohang-data`，升级或重建容器不会丢数据。
- 容器以非 root 用户 UID/GID `10001:10001` 运行。使用命名卷时无需手工处理权限；改用宿主机目录绑定时，必须让该目录对 `10001:10001` 可写。
- 应用会根据浏览器请求的 `Origin` 协议分别处理：HTTPS 来源使用 `Secure` Cookie，HTTP 来源仅用于可信局域网且不使用 `Secure` Cookie。

## 准备 ARMv7 镜像

推荐在支持 Buildx 的电脑上交叉构建，再导出给玩客云。玩客云本身也能原生构建，但低配设备编译 Go 程序和构建镜像会明显更慢，内存紧张时还可能失败。

```bash
docker buildx build \
  --platform linux/arm/v7 \
  -t daohang:armv7 \
  --load .
```

如果目标机器不能直接拉取构建结果，在电脑上导出 Docker 镜像归档并传到玩客云（这是 `docker save` 镜像包，不是单独的程序二进制压缩包）：

```bash
mkdir -p dist
docker save daohang:armv7 | gzip > dist/daohang-armv7-image.tar.gz
# 将该文件传到玩客云后执行
gzip -dc dist/daohang-armv7-image.tar.gz | docker load
```

已经把源码传到玩客云、且设备资源足够时，也可以直接在设备上执行 `docker compose build`。

当前开发机没有 Docker 时，仍可用以下命令验证 ARMv7 编译；产物不能在本机直接运行：

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -trimpath -ldflags="-s -w" -o daohang-armv7 .
```

## 生成密码哈希

在源码目录用本机 Go 生成，或在玩客云上运行已构建的镜像生成：

```bash
go run . -gen-hash
```

ARMv7 设备上也可以执行：

```bash
docker run --rm -it --entrypoint /app/daohang daohang:armv7 -gen-hash
```

命令输出一整行 `$argon2id$v=19$m=65536,t=1,p=4$...$...`。在 `.env` 文件中使用单引号包裹，避免 shell 或 Compose 把 `$` 展开；在 1Panel、Docker 管理面板的环境变量输入框中，请粘贴不带引号的原始值，因为输入框会原样传递内容，不会像 `.env` 文件那样处理引号。当前程序同时兼容这两种填法。

## 填写环境变量

```bash
cp .env.docker.example .env
chmod 600 .env
```

最少需要正确填写以下两项：

| 变量 | 填法 |
| --- | --- |
| `PASSWORD_HASH` | `.env` 文件使用单引号包裹；1Panel 等面板的环境变量输入框粘贴不带引号的原始 PHC 字符串。 |
| `SITE_ORIGINS` | 浏览器实际访问的全部完整源，使用英文逗号分隔，例如 `https://nav.example.com,https://backup.example.com,http://192.168.1.6:8080`。不能带路径、末尾斜杠或查询参数。 |

其余变量的部署建议：

| 变量 | 容器中的建议值 | 说明 |
| --- | --- | --- |
| `LISTEN_ADDR` | `0.0.0.0:8080` | 容器内必须监听所有网卡；Compose 已将宿主机端口限制为 `127.0.0.1`。 |
| `TRUST_PROXY` | 有可信反向代理时填 `true`，否则 `false` | 直接暴露应用端口时不要开启。 |
| `TRUSTED_PROXY_CIDRS` | `127.0.0.0/8,::1/128,172.16.0.0/12` | 同时覆盖本机回环和常见 Docker 网桥。代理网段固定后，应收缩为实际网段。 |
| `TZ` | `Asia/Shanghai` | 用于设备列表时间显示；镜像已包含 `tzdata`。 |

如果反向代理与容器不在同一网络，先在宿主机查看应用日志中的来源 IP，再将对应的单个网段写入 `TRUSTED_PROXY_CIDRS`。不要为了省事填写 `0.0.0.0/0`。

## 启动与端口映射

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f daohang
```

默认端口映射为：

```text
宿主机 127.0.0.1:8080  ->  容器 0.0.0.0:8080
```

这表示只有宿主机本地的反向代理可以访问应用，公网不能绕过 HTTPS 直接访问。若反向代理也运行在 Docker 中，优先把代理和本服务放进同一自定义网络，并让代理访问 `http://daohang:8080`，此时不需要发布宿主机端口。只有确实需要局域网临时调试时，才把端口改成 `"0.0.0.0:8080:8080"`；这仍然不能替代 HTTPS。

如果修改了容器内部端口，必须同时修改 `.env` 的 `LISTEN_ADDR`、Compose 的 `ports` 和健康检查 URL。通常不需要改端口，宿主机冲突时只需改左侧映射，例如 `"127.0.0.1:18080:8080"`，`LISTEN_ADDR` 保持 `0.0.0.0:8080`。

反向代理必须传递真实客户端地址和原始协议，并覆盖客户端自带的请求头。例如宿主机 Caddy：

```caddyfile
nav.example.com {
    reverse_proxy 127.0.0.1:8080 {
        header_up X-Real-IP {remote_host}
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto {scheme}
    }
}
```

部署后访问 `https://nav.example.com`。程序会按当前请求在 `SITE_ORIGINS` 中对应的协议处理：HTTPS 源使用 `Secure` Cookie 和 Web Crypto 挑战，HTTP 源使用非 `Secure` Cookie 并跳过浏览器无法在非安全上下文执行的挑战。HTTP 登录只建议在可信局域网使用。

如果出现“登录后又回到登录页”，依次检查 `SITE_ORIGINS` 是否完全一致、浏览器实际协议是否与配置一致、`TRUST_PROXY` 与 `TRUSTED_PROXY_CIDRS` 是否覆盖代理来源，以及代理是否传递了正确的 `X-Forwarded-Proto`。

## 数据卷、绑定目录与备份

默认命名卷由 Docker 管理，不需要填写宿主机路径：

```text
daohang-data  ->  /app/data
```

查看卷的实际挂载位置：

```bash
docker volume inspect daohang_daohang-data
```

如果希望直接使用宿主机目录，例如 `/opt/daohang/data`，把 Compose 的 `volumes` 改为：

```yaml
    volumes:
      - /opt/daohang/data:/app/data
```

然后先修复权限：

```bash
sudo mkdir -p /opt/daohang/data
sudo chown -R 10001:10001 /opt/daohang/data
sudo chmod 700 /opt/daohang/data
```

玩客云上挂载到 FAT/NTFS、SMB 等不支持 Unix 所有者和权限的文件系统时，程序可能无法原子写入或上报权限错误；此时优先使用本机 ext4 目录或 Docker 命名卷。

在线备份命名卷：

```bash
docker compose exec daohang tar -czf - -C /app/data . > daohang-data-$(date +%F).tar.gz
```

升级前也可以直接复制整个数据目录：

```bash
docker cp daohang:/app/data "./data-backup-$(date +%F)"
```

恢复目录时先停止容器，但不要删除容器和命名卷：

```bash
docker compose stop daohang
docker cp "./data-backup-YYYY-MM-DD/." daohang:/app/data
docker compose start daohang
```

执行 `docker compose down` 会删除容器但保留命名卷；之后需要先执行 `docker compose up -d` 重新创建容器，再按上面的“停止、复制、启动”步骤恢复。只用 `docker compose down -v` 才会删除数据卷，升级前不要执行该命令。只恢复 `navigation.json` 而保留旧 `sessions.json` 不会解除已有登录会话；需要让所有设备重新登录时，可在站点设置中“退出所有设备”，或停服后删除 `sessions.json`。

## 删除镜像

不再使用容器后，可以停止并删除容器，同时保留导航数据卷：

```bash
docker compose down
docker rmi daohang:armv7
```

下次需要时重新构建或重新加载镜像即可。不要执行 `docker compose down -v`，除非确定要连同 `/app/data` 中的导航和会话数据一起删除。

## 常用排查

```bash
docker compose config
docker compose logs --tail=100 daohang
docker inspect --format '{{.Architecture}} {{.Os}}' daohang:armv7
docker compose exec daohang ls -la /app/data
docker compose exec daohang id
```
