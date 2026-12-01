# 自托管浏览器导航页

一个面向单用户的 Go 导航页。后端只依赖标准库和 `golang.org/x/crypto/argon2`，前端资源通过 `go:embed` 编入可执行文件。

## 功能与约束

- 页面：`/`（展示）、`/settings`（编辑入口）、`/login`。
- 导航数据以 `./data/navigation.json` 为规范数据源；`./data/navigation.js` 是用于离线展示的派生副本。
- 运行配置保存到 `./data/config.json`。
- 会话保存到 `./data/sessions.json`，文件中只保存 token 的 SHA-256 十六进制摘要，不保存 token 原文。
- 设置页可以查看登录设备、撤销其他设备，并调整站点标题和会话时长。
- 默认监听 `127.0.0.1:8080`；只有显式设置 `LISTEN_ADDR` 才会监听其他地址。
- 前端使用 DOM API 和 `textContent` 渲染数据，全站没有使用 `innerHTML`。

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `PASSWORD_HASH` | 是 | 无 | Argon2id 的完整 PHC 字符串，启动时会严格解析；格式或参数不正确会直接退出。 |
| `SITE_ORIGIN` | 是 | 无 | 浏览器访问的完整源，例如 `https://nav.example.com`。必须包含协议和主机，不能带路径、查询参数或片段。所有写接口都校验 `Origin` 与该值完全一致。 |
| `LISTEN_ADDR` | 否 | `127.0.0.1:8080` | HTTP 监听地址。 |
| `TRUST_PROXY` | 否 | `false` | 只有服务确实部署在可信反向代理后方时才设为 `true`。 |
| `TRUSTED_PROXY_CIDRS` | 否 | `127.0.0.0/8,::1/128` | 允许提供 `X-Real-IP` / `X-Forwarded-For` 的可信代理网段。只有直连来源命中该网段时才会使用这些头。 |

会话时长的初始值由 `data/config.json` 控制；文件不存在时默认 `7` 天。登录后可在设置页修改，合法范围是 `1–400` 天。启动时如果读到小于 `1` 的旧值，会收敛到默认 `7` 天；大于 `400` 的值会收敛到 `400`。

## 构建与生成密码哈希

```bash
go build -o nav .
```

构建后运行交互式子命令：

```bash
./nav -gen-hash
```

也可以通过管道传入密码，避免密码进入命令参数或 shell 历史：

```bash
read -rsp 'Password: ' NAV_PASSWORD
printf '%s' "$NAV_PASSWORD" | ./nav -gen-hash
unset NAV_PASSWORD
```

命令输出一行完整 PHC 字符串，例如：

```text
$argon2id$v=19$m=65536,t=1,p=4$<base64salt>$<base64hash>
```

通过环境变量传入时建议使用单引号，避免 shell 展开 `$`：

```bash
export PASSWORD_HASH='$argon2id$v=19$m=65536,t=1,p=4$...$...'
export SITE_ORIGIN='https://nav.example.com'
./nav
```

本地开发也可以把配置写入当前目录的 `.env`：

```dotenv
LISTEN_ADDR=127.0.0.1:8080
SITE_ORIGIN=http://localhost:8080
PASSWORD_HASH='$argon2id$v=19$m=65536,t=1,p=4$...$...'
TRUST_PROXY=false
TRUSTED_PROXY_CIDRS=127.0.0.0/8,::1/128
```

程序启动时会读取 `.env`，但不会覆盖进程中已经存在的环境变量，所以生产环境仍可优先使用系统环境变量。真实 `.env` 和 `data/` 均已加入 `.gitignore`；仓库中的 `.env.example` 只提供占位值。

> 会话 Cookie 强制带 `Secure`，所以公网登录必须通过 HTTPS。公网部署时应让应用只监听回环地址或内网地址，并由反向代理终止 TLS。

## 反向代理

应用不包含 Dockerfile 或 Compose 文件。下面是一个只监听本机的 Caddy 示例：

```caddyfile
nav.example.com {
    encode zstd gzip

    reverse_proxy 127.0.0.1:8080 {
        # 覆盖客户端传入的来源信息，避免伪造。
        header_up X-Real-IP {remote_host}
    }

    header {
        -Server
    }
}
```

部署要点：

1. `SITE_ORIGIN` 必须填写与浏览器访问地址完全一致的外部源。
2. 服务位于 Caddy 后方时设置 `TRUST_PROXY=true`，并让 `TRUSTED_PROXY_CIDRS` 只包含实际代理地址。
3. 如果 Caddy 与应用运行在容器网络中，代理来源通常是私网地址；应填写精确的容器或宿主机 CIDR，不要直接信任整个公网。
4. 不要让应用端口同时暴露到公网，否则客户端可能绕过 TLS 反向代理。
5. 反向代理应覆盖 `X-Real-IP`，而不是原样透传客户端提供的值。

## 数据文件

```text
data/
├── navigation.json   # 规范导航数据，导航保存的唯一提交点
├── navigation.js     # window.NAV_DATA = <JSON>; 派生副本
├── config.json       # 会话时长、站点标题、密码开关
└── sessions.json     # 持久化会话，只含 token hash
```

- 首次启动若文件不存在，服务正常启动：导航为空，超时默认为 7 天。
- 第一次保存或登录后才创建对应文件。
- 写入使用“同目录临时文件 → `fsync` → 关闭 → `os.Rename` → 目录 `fsync`”。
- 导航保存时先准备 JSON 和 JS 临时文件，再提交 `navigation.json`。如果 rename 已完成但父目录同步失败，内存仍切换到新数据，并记录日志；启动时会从 `navigation.json` 重建 `navigation.js`。
- 配置和会话文件也使用原子写入。rename 成功后的目录同步失败会被记录为持久性告警，不会让调用方把内存留在旧版本。
- 数据目录由程序以 `0700` 创建，数据文件以 `0600` 写入。

## 登录与访问控制

- 密码校验使用 Argon2id；同一进程内密码校验全局串行，避免低配设备被并发哈希瞬间压满。
- 登录队列容量为 3：最多 1 个正在执行、2 个等待；第 4 个并发请求直接返回 `429`。
- 单 IP 连续失败 5 次后锁定该 IP 15 分钟；成功登录会清除该 IP 和全局挑战计数。
- 前 2 次失败不打扰用户；从第 3 次起必须提交服务端签发的 PoW 挑战后才校验密码。
- PoW 挑战绑定 IP、有效期 2 分钟、一次性使用；难度为 16 位前导零，客户端使用 Web Crypto 计算并分批让出主线程。
- 15 分钟窗口内任意来源累计 3 次失败后，所有新 IP 的登录也进入 PoW 模式。这是全局“提高挑战门槛”，不是全局登录锁定。
- 挑战最多保存 128 个，每个 IP 同时只有一个未过期挑战；满额时淘汰最早过期项，避免挑战表反过来阻塞新的合法来源。
- 登录请求体限制为 8 KiB，其他 JSON 请求体限制为 1 MiB；所有写接口校验方法和 `Origin`。
- 会话最多保留 64 个，按最久未使用顺序淘汰；后台每 10 分钟清理过期项。
- `sessions.json` 中的 token 只保存 SHA-256 摘要；Cookie 设置 `HttpOnly`、`Secure`、`SameSite=Lax`。

## 响应与缓存

- 标准库 Gzip 中间件正确解析 `Accept-Encoding` 的 q 值和 `*`；`gzip;q=0` 不压缩。
- HTML 和 API 响应使用 `Cache-Control: no-store`。
- 内嵌静态资源使用 `Cache-Control: public, max-age=3600`。
- 导航展示页按每批最多 240 个书签、8 个分类、约 10ms 的预算渐进渲染，避免一次性创建全部 DOM。
- 所有响应设置 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、CSP 和 HSTS。

## 测试

```bash
go test ./...
go vet ./...
node --check web/index.js
node --check web/login.js
node --check web/settings.js
```

测试覆盖 PHC 解析与密码校验、会话持久化/过期/撤销/存储哈希、设备列表与撤销 API、IP 与全局挑战阈值、无全局锁定、PoW 有效/无效/过期/IP 绑定/一次性消费、登录队列、Origin/Content-Type 校验、可信代理解析、Cookie 范围、Gzip q 值、静态缓存、原子落盘、导航渐进渲染相关前端语法和 `navigation.js` 格式。

## 安全边界

这是单用户工具，不提供多租户、审计、密码找回或公网注册。登录限速和 PoW 只能提高自动化爆破成本，不能阻止分布式来源的持续请求；公网部署仍应只暴露 TLS 反向代理端口，并限制代理来源网段。
