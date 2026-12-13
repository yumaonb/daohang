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

Windows 下可运行 `go build -o nav.exe .` 构建，再启动 `nav.exe`。本仓库不依赖 `1.bat` 等本地快捷脚本。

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

## 部署方式说明

Cloudflare Pages 静态托管是可选方案；也可以继续在同一局域网中直接访问 Go 单体服务，由 Go 同时提供嵌入式页面和 API。局域网直连下静态文件使用可重新验证的浏览器缓存策略；HTML 仍按需获取最新内容。两种方式均保留，不要求迁移。

## 可选：Cloudflare Pages 静态前端

默认单体部署仍然可用：Go 二进制继续提供嵌入式页面和 API。Pages 是可选的独立前端构建，产物只写入 `dist/pages/`，不要把仓库根目录作为 Pages 发布目录。构建只读取 `web/` 中 allowlist 内的 HTML、CSS、JavaScript，不会复制 `data/`、`.env`、Go 文件或其他仓库内容。构建时的 API 地址是公开配置，不得放入密码、token 或其他秘密。

需要 Node.js 20 或更高版本（脚本只使用 Node 内置模块）。在仓库根目录运行：

```bash
# 默认同源 API，适用于静态站和 API 共用 origin 的部署
node scripts/build-frontend.mjs

# 分离部署：让浏览器直接访问可公开解析且有有效 HTTPS 证书的 Go API
node scripts/build-frontend.mjs --api-base=https://api.example.com

# 也可通过 Pages 环境变量配置，命令行 --api-base 优先
API_BASE=https://api.example.com node scripts/build-frontend.mjs
```

在 Cloudflare Pages 项目中，将构建输出目录设置为 `dist/pages`，构建命令设置为 `node scripts/build-frontend.mjs`，再设置可选的公开环境变量 `API_BASE=https://api.example.com`；也可以直接在命令中使用 `--api-base`，命令行参数优先于环境变量。省略两者时生成同源 API 配置。也可在本地构建后用 Wrangler 发布该目录：

```bash
npx wrangler pages deploy dist/pages --project-name=YOUR_PAGES_PROJECT
```

`API_BASE` 仅用于构建，不读取服务器 `.env` 文件；显式传入 `--api-base=` 可覆盖已有环境变量并恢复同源。`/config.js` 由静态构建生成并在共享脚本之前注入，源 HTML 无需引用它；单体部署没有此文件时由 API 客户端默认使用同源地址。

前端域名和 API 必须分别配置并使用 HTTPS；玩客云 API 必须能由用户浏览器直接访问，Pages 不会代理、公开或打通内网 API。当前前端已统一使用可配置 API 基址和凭据请求，Go 后端已实现凭据 CORS/OPTIONS、ETag 条件读取和版本冲突保护。导航版本通过 `X-Navigation-Version` 单独提供，避免 CDN 将表示层 ETag 弱化后影响保存校验。部署时在 `SITE_ORIGINS` 精确允许 Pages 的浏览器来源，并确认后端部署和防火墙/反向代理可达后再切换前端。

建议使用同一注册域下的 HTTPS 子域，例如 `nav.example.com` 和 `api.example.com`。它们是不同 origin，前端请求仍需要 API 正确配置 CORS 和 credentials；同站点子域通常不因跨 origin 本身就要求扩大 Cookie Domain。若使用 `pages.dev` 与另一个站点的 API，则可能受浏览器第三方 Cookie 策略影响，不能假定 `SameSite=None` 可绕过浏览器限制。登录仍由 API 的 HttpOnly 会话 Cookie 和服务器鉴权控制。详见 [Fetch credentials/CORS](https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch#including_credentials) 与 [Cloudflare Pages headers](https://developers.cloudflare.com/pages/configuration/headers/) 文档。

构建会在 `config.js` 写入 API 基址和脚本可用的指纹资源名；该文件不含秘密并要求每次重新验证。HTML 同样重新验证，指纹 CSS/JS 使用一年 immutable 缓存。产物显式映射 `/`、`/login`、`/settings`、`/settings/site`、`/settings/devices`，并带有 `404.html`；未知路径不会回退到首页。CSP 的 `connect-src` 只放行同源和配置的 API origin。运行时站点标题在静态 HTML 中使用“自托管导航页”默认值；管理配置里的标题不会因此被公开注入静态文件。

上述五个入口路径均单独声明 `Cache-Control: public, max-age=0, must-revalidate`，不只依赖 `/*.html` 匹配；`/config.js` 同样重新验证。CSP 沿用单体模式的样式兼容策略 `style-src 'self' 'unsafe-inline'`，保留拖拽和提示动画中的动态样式；脚本仍限制为 `script-src 'self'`，不开放内联脚本或 `eval`。

部署前可运行静态构建测试：

```bash
node --test tests/build-frontend.test.mjs
node --test tests/settings-login.test.mjs tests/navigation-cache.test.cjs
```

`/api/site` 返回最小公开元数据 `siteTitle`、`passwordEnabled`，用于静态页标题和无密码登录跳转；不公开管理配置。站点设置加载、保存后使用服务器确认的 `config.site_title` 更新当前页面标题和品牌文字，其他页面下次加载时读取新标题。

保存 `/api/save` 必须带读取时取得的 `If-Match` 版本：缺少版本返回 `428`，版本冲突返回 `412`，不会覆盖其他设备的新数据。成功响应包含服务器确认的规范化导航和新版本。更新后端时应同步发布新版嵌入式前端或 Pages 产物；旧编辑器需刷新后再保存。

### 本机导航缓存

- 设置页的“在此设备保留导航数据”默认开启，在 IndexedDB 保留可更新的导航副本；主动关闭后只在页面内存中使用导航数据，并记住此设备的关闭选择。
- 稳定数据库 `navigation-cache` 中的固定键 `navigation/current` 最多保存一份当前快照。更新覆盖旧记录，不按版本、日期或构建创建历史副本；自动化测试连续保存 100 次后仍只有一条快照记录。
- 当前快照的 UTF-8 序列化预算为 5 MiB；超限、配额不足或存储不可用时仍可在线读取和保存，界面提示未能保留本地副本，不将服务器成功保存误报为失败。
- 成功检查后的 10 分钟内普通浏览复用有效副本；超时后进入或切回导航页再后台检查。手动刷新绕过间隔；使用 ETag/304 降低重复传输，不持续轮询。
- “清除本机缓存”只清本应用的导航副本并使在途旧请求失效，不立即联网回填；下次明确打开或加载导航时再按设置重建。设置页本身不获取整份导航。
- 关闭本机保留、退出、收到明确 401 或切换后端会清理私人副本，并向其他标签页同步失效。退出请求失败时，本机仍执行清理，但会提示服务端会话未确认撤销；存储清理报错时不会声称已经删除成功。
- 本地副本不是正式数据或永久备份。浏览器可清理网站数据；设备离线时服务器无法立即撤回已保留的内容。正式数据仍在后端，超时本身不删除有效旧副本。

上述应用数据副本与静态资源 HTTP 缓存分开管理；当前不使用 Service Worker 或 Cache Storage，也不为每次保存创建新的缓存容器。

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
