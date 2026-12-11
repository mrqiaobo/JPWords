# JPWords 同步服务

零依赖的 Node 服务：一个 SQLite 文件存状态，三组接口负责配对、读取和带版本写回。网页版通过 `js/sync.js` 连接它。

需要 Node.js 22.13 或更高（用到内置的 `node:sqlite`；推荐 24 LTS），不需要 `npm install`。

## 第一次部署

```bash
# 1. 生成第一台设备的配对码（写入数据库后退出）
node server/index.mjs --pair-code

# 2. 长期运行（默认 127.0.0.1:8787，数据在 server/data/jpwords.db）
ALLOWED_ORIGINS=https://mrqiaobo.github.io node server/index.mjs --port 8787
```

把服务放在 Caddy 后面，自动拿 HTTPS：

```
jpwords.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

然后网页「设置 → 同步」里填 `https://jpwords.example.com` 和第一台设备的配对码。另一台设备用已连接设备生成的配对码（设置页「生成配对码」）。

## 选项与环境变量

| 参数 / 变量 | 默认 | 说明 |
|---|---|---|
| `--port` / `PORT` | `8787` | 监听端口 |
| `--host` / `HOST` | `127.0.0.1` | 监听地址；交给 Caddy 反代时保持本机 |
| `--data` / `DATA_DIR` | `server/data/jpwords.db` | SQLite 文件路径 |
| `--origins` / `ALLOWED_ORIGINS` | `https://mrqiaobo.github.io` | 允许的网页来源，逗号分隔 |
| `--pair-code` | — | 生成一个配对码后退出 |

## 接口

所有接口只接受 JSON；除 `/v1/pair` 外都要 `Authorization: Bearer <设备令牌>`。

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/health` | 存活检查 |
| `POST` | `/v1/pair` | `{code, label}` → `{token, deviceId}`；配对码一次性、10 分钟有效 |
| `POST` | `/v1/pair/code` | 已登录设备生成新配对码 → `{code, expiresAt}` |
| `GET` | `/v1/state` | → `{version, state, updatedAt}`；空账号是 `version: 0, state: null` |
| `PUT` | `/v1/state` | 头 `If-Match: <version>`，体 `{state}`；成功 `{version}`，版本过期 `409` 并返回当前状态 |
| `GET` | `/v1/devices` | 已配对设备列表 |
| `DELETE` | `/v1/devices/:id` | 撤销某台设备（令牌立即失效） |

状态上限 2 MB；超过返回 `413`。请求体上限为上限加 64 KB。

## 安全

- 令牌是 32 字节随机值，数据库只存 SHA-256 散列；撤销设备就是删一行。
- 配对码 6 位数字、一次性、10 分钟过期；同一 IP 每分钟最多尝试 10 次。
- CORS 只允许 `ALLOWED_ORIGINS` 里的来源；浏览器之外的请求也能带令牌访问，所以令牌要当密码保管。
- 只监听 127.0.0.1，由 Caddy 终止 TLS；不要把 8787 直接暴露到公网。
- 单账号模型：所有设备共享同一个 `default` 账号，没有多用户与共享。

## 备份与迁移

数据就是一个 SQLite 文件。备份时停掉服务再复制，或者连 `jpwords.db-wal`、`jpwords.db-shm` 一起复制：

```bash
cp -a server/data/jpwords.db* /backup/jpwords-$(date +%F)/
```

迁移到新机器：复制数据库文件和本目录代码，重新启动即可；配对关系保存在数据库里，不用重新配对。

## 常驻运行

systemd（Linux）：

```ini
[Unit]
Description=JPWords sync
After=network.target

[Service]
WorkingDirectory=/opt/jpwords
Environment=ALLOWED_ORIGINS=https://mrqiaobo.github.io
ExecStart=/usr/bin/node server/index.mjs --port 8787
Restart=always

[Install]
WantedBy=multi-user.target
```

macOS 可以用 `launchd`，或者用 `tmux`/`screen` 跑着；服务本身无状态依赖，重启不会丢数据。

## 测试

```bash
npm test
```

服务端测试用临时 SQLite 文件，覆盖配对、单次码、版本冲突、大小限制、CORS 和设备撤销。
