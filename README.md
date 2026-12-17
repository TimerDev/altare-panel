# Altare 自动签到 + AFK 挂机面板

> 一个带网页界面的 Altare 自动化工具：每日签到、AFK 挂机赚积分、余额与收益监控。

[![Docker](https://img.shields.io/badge/docker-ready-blue)](https://www.docker.com/)
[![Node](https://img.shields.io/badge/node-%3E%3D18-green)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

## 功能

- **网页登录** — 输入 Altare 账号密码，凭据仅保存在本地容器
- **两步验证支持** — 若账号需要验证码，页面自动弹出输入框，支持重发
- **每日自动签到** — 可设置签到时刻，支持 **±N 分钟随机波动**
- **手动签到** — 面板一键立即签到，实时查看签到状态与连签天数
- **AFK 挂机** — 30 秒心跳，稳定赚取积分
- **智能停止** — 达到每日上限自动停止，次日在服务端归零后自动恢复
- **余额监控** — 钱包余额、今日收益、达到上限进度条

## 快速开始

```bash
git clone <this-repo>
cd altare-panel

docker compose up -d --build
```

打开 `http://<主机IP>:8899`，输入 Altare 账号密码登录。

登录后自动开始：签到 → AFK 挂机 → 达上限停止 → 次日恢复。

## 界面说明

**登录页** — 账号密码；若需验证码会自动切换出验证码输入框。

**面板页**

| 卡片 | 内容 |
|---|---|
| 钱包余额 | 当前余额（美元 + bolts） |
| 今日 AFK 收益 | 今日收益 / 日上限，带进度条 |
| AFK 状态 | 运行中 / 已达上限 / 已停止 + 最后心跳时间 |
| 连续签到 | 连签天数 + 今日是否可签 |

**自动签到设置**

| 项 | 说明 |
|---|---|
| 签到时间 | 基准时刻，如 `08:00` |
| 随机波动 | `±30` 分钟，每天在 `07:30 ~ 08:30` 之间随机取一个时刻 |
| 自动签到 | 开关 |
| 自动 AFK | 开关 |

> 波动按日期做种子计算：**同一天内多次刷新结果一致**，不同日期各不相同。这样避免每天固定时刻触发。

## 工作原理

依据 Altare 前端源码还原，行为与网页版一致：

| 接口 | 用途 | 频率 |
|---|---|---|
| `POST /api/auth/login` | 登录 | 一次 |
| `POST /api/auth/login/challenge` | 提交验证码 | 按需 |
| `POST /api/tenants/{id}/rewards/claim` | 每日签到 | 每天一次 |
| `POST /api/tenants/{id}/rewards/afk/start` | 启动挂机 | 一次 |
| `POST /api/tenants/{id}/rewards/afk/heartbeat` | 心跳 | **30 秒** |
| `POST /api/tenants/{id}/rewards/afk/stop` | 停止 | 达上限/退出时 |

**关键行为**

| 场景 | 处理 |
|---|---|
| 心跳返回 429（限流） | 静默保持会话，不重连 |
| 心跳返回 400（会话失效） | 连续 3 次后重建 |
| 服务端已有活跃会话（409） | 直接接管，不报错 |
| 达到日上限 | 停止挂机，记录状态 |
| 次日服务端归零 | 自动重启挂机 |
| **token 过期（任意接口 401）** | 用已保存的加密凭据自动重新登录，并用新 token 重放原请求 |
| **token 临近过期** | 调度器每分钟检查，按 JWT `exp` 或 7 天兜底提前续期（最多提前 12 小时） |
| **自动重登需要邮箱验证码** | 面板弹出验证码输入框；30 分钟内不重复发码 |
| **自动重登失败** | 指数退避（15s → … → 15 分钟），并发 401 合并为一次登录 |

> **为什么以前跑几天就不跑了**：Altare 的登录 token 有效期约 7 天。旧版本只在容器启动时登录一次，
> token 过期后所有接口都返回 401；心跳循环只会“重建 AFK 会话”，但重建请求仍然带着过期的旧 token，
> 于是永远失败直到手动重启。现在任何 401 都会自动重新登录并重放请求，同时调度器会提前续期，可长期无人值守运行。
> token 过期时间与重登失败次数也会在 `/api/status` 的 `tokenExpiresAt` / `reloginFailures` 字段里返回，方便排查。

> **日界按 UTC 计算**，即北京时间早上 8 点。上限判断始终读服务端 `earnedTodayCents`，不受本地时区影响。

## 配置

### 环境变量

复制 `.env.example` 为 `.env` 后按需修改：

```bash
cp .env.example .env
```

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8899` | 宿主机访问端口 |
| `CONTAINER_NAME` | `altare-panel` | 容器名 |
| `TZ` | `Asia/Shanghai` | 时区，仅影响日志显示 |
| `NETWORK_NAME` | `altare-panel-net` | Docker 网络名 |
| `NETWORK_EXTERNAL` | `false` | 网络是否已存在（外部创建） |

### 网络配置

支持三种场景：

**场景 A：默认（独立网络）**

不配置任何网络变量，compose 自动创建 `altare-panel-net`：

```bash
docker compose up -d
```

适合单独部署，不需要和其他容器互通。

**场景 B：接入已有网络（推荐配合反向代理）**

如果已有 NPM / Traefik / Caddy 在跑，想让它们直接访问面板：

```env
NETWORK_NAME=npm_default
NETWORK_EXTERNAL=true
```

```bash
docker compose up -d
```

此时容器接入 `npm_default` 网络，反代可以直接用容器名 `altare-panel:8899` 访问，**不需要暴露宿主机端口**。

> 查看现有网络：`docker network ls`

**场景 C：自定义新网络名**

想用自己起的名字，由 compose 创建：

```env
NETWORK_NAME=my-net
NETWORK_EXTERNAL=false
```

### 端口

改宿主机端口（容器内固定 8899）：

```env
PORT=8080
```

或在 `docker-compose.yml` 直接改：

```yaml
ports:
  - "8080:8899"
```

## 安全设计

### 面板登录

面板本身有独立的账号密码，与 Altare 账号无关。

```env
ALTARE_PANEL_USER=admin
ALTARE_PANEL_PASSWORD=你的强密码
```

**实现细节**：

| 项 | 方案 |
|---|---|
| 密码哈希 | **scrypt**（N=16384, r=8, p=1，约 50ms/次） |
| 会话 | HMAC-SHA256 签名 Cookie，**HttpOnly + SameSite=Strict** |
| 有效期 | **7 天**（改密码则全部失效） |
| HTTPS | 检测 `X-Forwarded-Proto`，自动加 `Secure` |
| 暴力破解 | 10 分钟内失败 8 次锁定 |
| 时序攻击 | `timingSafeEqual` 常量时间比较 |
| API 访问 | 未认证返回 401，**不带 `WWW-Authenticate`**（避免浏览器弹窗） |

**双通道认证**：

```
浏览器 → 登录页 → Cookie（7 天）
脚本   → Authorization: Basic（每次带凭据）
```

### 凭据加密

Altare 账号密码用 **AES-256-GCM** 加密存储：

```env
ALTARE_ENC_KEY=openssl rand -base64 32 的输出
```

`data/credentials.json` 内容：

```json
{
  "v": 1,
  "iv": "2be1c7bd...",
  "tag": "eff03a82...",
  "data": "34f3ee56..."
}
```

**文件中不含任何明文。** 换密钥后解密失败，需重新登录。

### 改密码

面板页面底部有「修改面板密码」，或直接改 `.env` 后重启容器。

### 建议

| 场景 | 建议 |
|---|---|
| 只内网访问 | `ALTARE_PANEL_PASSWORD` 可不设，但建议设 |
| 走 NPM/Tunnel 公网访问 | **必须设** `ALTARE_PANEL_PASSWORD` + `ALTARE_ENC_KEY` |
| 多用户 | 不支持，单账号 |

⚠️ **不要用 Basic Auth / Access List 包一层**：会破坏 `/api/*` 的 XHR 调用（浏览器 fetch 不自动带 Basic 凭据）。

## 数据持久化

```
data/
├── credentials.json   # Altare 账号（AES-256-GCM 加密）
├── settings.json      # 签到设置 + 面板密码哈希
└── state.json         # tenant 等运行状态
```


挂载到宿主机 `./data`，容器重建不丢登录。

**清除登录信息**：

```bash
rm -rf data/ && docker compose restart
```

## 常用命令

```bash
docker compose logs -f              # 实时日志
docker compose restart              # 重启
docker compose down                 # 停止
docker compose up -d --build        # 更新后重建
```

## 故障排查

**登录失败 / 429 限流**
Altare 服务端有全局限流。程序自带 6 次重试（间隔递增），通常自动恢复。

**提示需要验证码**
检查邮箱；页面有「重新发送」按钮。若长时间收不到，去 Altare 官网手动登录一次。

**AFK 启动失败，提示需要人机验证**
浏览器打开 `https://console.altare.gg/billing/rewards/afk`，手动通过一次验证，之后短期有效。

**积分不增长**
1. 面板是否显示「运行中」
2. 日志里心跳是否持续
3. 是否已达日上限（看进度条）

**容器时间不对**
`TZ` 只影响日志显示。日上限判断始终用服务端数据。

## 安全提示

- 凭据以 **AES-256-GCM 加密**存在 `data/credentials.json`（权限 600）
- 面板有独立登录（scrypt 哈希 + 7 天会话 Cookie）
- **必须设置** `ALTARE_PANEL_PASSWORD`（否则面板无认证）
- **强烈建议设置** `ALTARE_ENC_KEY`（否则用内置默认密钥）
- 即使有面板登录，仍建议**不要直接暴露公网**：
  - 优先内网访问
  - 或前置 NPM + HTTPS
  - 或用防火墙限定 IP

## 免责声明

本项目仅用于个人账号的自动化操作，与 Altare 官方无关。使用者需自行承担账号风险，包括但不限于服务条款变更、账号限制等。请遵守目标服务的使用条款。

## License

[MIT](LICENSE)
