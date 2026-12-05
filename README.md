# 自托管导航页

一个面向单用户、自托管场景的 Go 导航页。作者主要用它管理自己的常用网站，并且把安全性、低资源占用和部署可控放在功能数量之前。

> [!IMPORTANT]
> 这是作者个人使用和维护的项目，不是商业成品。配置、接口、数据格式、界面和启动方式都可能发生破坏性变更，项目暂不承诺向后兼容、固定维护周期或商业支持。升级前请先备份 `data/`。

如果这个项目对你有帮助，欢迎 Star。Star、Issue 和 PR 较多时，后续会更多评估和采纳社区建议，并逐步完善相关功能和文档；当前维护仍以作者个人使用需求为主。

## 安全优先

这个项目以安全性为主，尤其针对低配置设备和公网自托管场景做了以下取舍：

- 登录密码使用 Argon2id 校验，并限制为全局串行处理，避免并发哈希瞬间占满低配设备。
- 登录队列最多容纳 3 个请求，最多 1 个执行、2 个等待，超出后直接返回 `429`。
- 单个 IP 连续失败 5 次后锁定 15 分钟；从第 3 次失败起要求完成轻量级 PoW 挑战，以提高自动化爆破成本。
- 多个 IP 累计失败后只会提高全局挑战门槛，不会因为少量失败而全局禁用登录。
- 会话 token 使用安全随机数生成，持久化时只保存 SHA-256 摘要；Cookie 使用 `HttpOnly` 和 `SameSite=Lax`，HTTPS 来源额外启用 `Secure`。
- 所有写接口校验 `Origin` 是否在配置的允许站点列表中，并校验请求方法和请求体大小。
- 前端使用 DOM API 和 `textContent` 渲染数据，不使用 `innerHTML`；响应带有 CSP、禁止嵌套和内容类型保护。
- 支持受控代理 IP 解析，默认只信任本机回环代理，避免伪造 `X-Forwarded-For`。
- 数据文件使用原子写入，数据目录和文件权限限制为仅服务用户可访问。

安全优先不等于零漏洞。公网部署仍应使用 HTTPS 反向代理、限制来源并配置外层限速；登录队列和 PoW 可以保护服务器资源，但不能消除分布式爆破或请求占用。

程序按 `SITE_ORIGINS` 中当前请求的实际协议处理 Cookie：HTTPS 来源使用 `Secure` Cookie，并通过浏览器 Web Crypto 完成登录挑战；HTTP 来源使用非 `Secure` Cookie，并停用无法在非安全上下文运行的 Web Crypto 挑战。HTTP 来源只应在可信局域网中配置，公网来源必须使用 HTTPS。

## 功能

- 分类和书签的浏览、添加、编辑与删除，以及可选 Bing、Google、Bilibili、百度或 GitHub 的网页搜索。
- 单用户密码登录，可查看登录设备并撤销其他会话。
- 可设置站点标题、会话有效期和是否启用访问密码。
- 前后端资源编译进单个可执行文件，运行时只需要一个二进制和数据目录。
- 导航展示采用渐进渲染，避免低配客户端一次性创建过多 DOM。

## 快速开始

需要 Go 1.23 或更高版本。先构建并生成密码哈希：

```bash
go build -o nav .
./nav -gen-hash
```

然后把 `.env.example` 复制为 `.env`，填入上一步生成的完整 `PASSWORD_HASH`：

```bash
cp .env.example .env
```

最简本地配置如下：

```dotenv
LISTEN_ADDR=127.0.0.1:8080
SITE_ORIGINS=http://localhost:8080
PASSWORD_HASH='$argon2id$v=19$m=65536,t=1,p=4$...$...'
TRUST_PROXY=false
TRUSTED_PROXY_CIDRS=127.0.0.0/8,::1/128
```

启动：

```bash
./nav
```

Windows 下构建和运行 `nav.exe` 即可。仓库中的 `1.bat` 只是本地开发时执行 `go run .` 的快捷脚本，正式运行建议直接使用编译后的二进制。

## 配置

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `PASSWORD_HASH` | 是 | 无 | Argon2id PHC 字符串，可通过 `-gen-hash` 生成。 |
| `SITE_ORIGINS` | 是* | 无 | 允许的浏览器完整源列表，使用英文逗号分隔，每一项都不能带路径。 |
| `SITE_ORIGIN` | 是* | 无 | 兼容旧配置的单个源；未设置 `SITE_ORIGINS` 时生效。两者同时设置时使用 `SITE_ORIGINS`。 |
| `LISTEN_ADDR` | 否 | `127.0.0.1:8080` | HTTP 监听地址。 |
| `TRUST_PROXY` | 否 | `false` | 只有确实位于可信反向代理后方时才设为 `true`。 |
| `TRUSTED_PROXY_CIDRS` | 否 | `127.0.0.0/8,::1/128` | 允许提供真实客户端 IP 的代理网段。 |

`SITE_ORIGINS` 和 `SITE_ORIGIN` 至少设置一个，推荐使用 `SITE_ORIGINS`。

程序启动时会读取当前目录的 `.env`，但不会覆盖已经存在的系统环境变量。生产环境优先使用系统环境变量；真实 `.env` 和 `data/` 已被 `.gitignore` 排除，不要提交或公开。

多个域名指向同一站点时，把所有浏览器实际访问的源写入 `SITE_ORIGINS`，例如：

```dotenv
SITE_ORIGINS=https://nav.example.com,https://backup.example.com
```

最多支持 32 个源。每个值都必须包含协议和主机名，不能带路径、查询参数或片段；协议和主机名会按不区分大小写进行比较。`SITE_ORIGIN` 保留用于旧配置兼容。

## 公网部署

1. 使用 Caddy、Nginx 等反向代理终止 HTTPS，并让应用只监听 `127.0.0.1` 或内网地址。
2. `SITE_ORIGINS` 必须包含浏览器实际访问的每一个源，不能只配置主域名。
3. 必须在代理层覆盖 `X-Real-IP` / `X-Forwarded-For` 和 `X-Forwarded-Proto`，不要原样透传客户端提供的值。
4. 只有代理来源可信时才设置 `TRUST_PROXY=true`，并让 `TRUSTED_PROXY_CIDRS` 尽量精确。
5. 不要绕过反向代理直接暴露应用端口。公网来源必须使用 HTTPS。
6. 建议在反向代理层限制登录请求速率和并发连接数，以应对多个 IP 的分布式尝试。

## 数据与备份

首次运行会自动创建 `data/`：

```text
data/
├── navigation.json   # 导航数据
├── navigation.js     # 用于离线展示的派生副本
├── config.json       # 站点标题、会话时长等配置
└── sessions.json     # 会话摘要、设备 IP 和 User-Agent
```

`data/` 包含个人导航和登录设备信息，不应进入 Git、公开镜像、截图或普通备份分享。升级前请完整备份该目录；由于项目可能发生破坏性变更，旧数据不保证能直接兼容新版本。

## 开发与测试

```bash
go test ./...
go vet ./...
node --check web/index.js
node --check web/login.js
node --check web/settings.js
node --check web/edit.js
```

## 项目状态

- 这是一个个人自用项目，功能会跟着作者的实际需求调整。
- Star、Issue 和 PR 较多时，会更多评估和采纳社区建议。
- 可能出现不兼容的配置、数据格式、API 和界面变更。
- 不提供 SLA，也不保证所有环境都能直接部署成功。
- 如果发现安全问题，请不要在公开 Issue 中直接给出可用的攻击细节，优先使用 GitHub 私密漏洞报告或私下联系作者。
