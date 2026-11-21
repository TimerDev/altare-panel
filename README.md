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

## 数据持久化

```
data/
├── credentials.json   # 登录凭据（0600 权限）
├── settings.json      # 签到设置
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

- 凭据以明文 JSON 存在 `data/credentials.json`（权限 600）
- 面板本身**没有独立密码**，仅有 Altare 登录态做会话隔离
- **不要直接暴露公网**。建议：
  - 只在内网访问
  - 或前置反向代理 + Basic Auth
  - 或用防火墙限定 IP

## 免责声明

本项目仅用于个人账号的自动化操作，与 Altare 官方无关。使用者需自行承担账号风险，包括但不限于服务条款变更、账号限制等。请遵守目标服务的使用条款。

## License

[MIT](LICENSE)
