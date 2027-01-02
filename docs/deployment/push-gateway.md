# 推送服务：AWS Lightsail + Docker Compose 部署

本文用于首次部署到 **Lightsail 单台 Linux 实例上的 Docker Compose**，命令以 **Ubuntu 24.04 LTS、普通登录用户 ubuntu** 为例。
如果现有实例使用其他系统，保留网络与服务配置步骤，按实际发行版调整安装命令；不要覆盖已有应用或磁盘。
YAML 配置、订阅授权和投递语义以[网关说明](../../packages/push-gateway/README.md)为准。

```text
Mac / 业务调用方 → https://push.example.com:443
                         ↓ Caddy
                  127.0.0.1:8092 → 网关容器 → Apple APNs → iPhone
                         ↓
                  /srv/runweave-push/data（SQLite）
```

采用与[随记](../../deploy/suiji/README.md)相同的管理方式：独立 Compose project、持久数据目录、
宿主机反向代理。容器只运行推送网关，与随记分开发布、重启和备份；可共用已有 Caddy 的 80/443。
网关使用 SQLite 与进程独占锁，当前只运行一个副本。本文不使用 Lightsail 托管容器服务，也不引入托管数据库。
云端不运行 Electron、Mac Backend 或 iOS 工程。
Mac 休眠、离线或 Backend 停止时，不会产生新的电量事件；云端网关不会代替 Mac 采集电量。

首次上线使用新的数据目录，并把 Mac Backend 与网关更新到同一代码版本。当前网关使用 schema 2，
不导入旧电量服务的试运行数据库，也不保留旧接口。Apple 密钥可在授权环境和 App ID 匹配时复用。

## 1. 准备 Lightsail 实例、静态 IP 和域名

在 Lightsail 控制台选择实例所在区域，使用 Linux/Unix → OS only → Ubuntu 24.04 LTS。
建议从 **2 GB 内存**的套餐起步；这是低流量服务的部署起点，未经容量压测。仓库安装、类型检查的
峰值内存可能高于运行时；若构建内存不足，在同架构 Linux 构建机生成发布目录后再传输。
优先选择含公网 IPv4 的 dual-stack 套餐，以便绑定静态 IPv4。

1. 在 **Networking → Create static IP** 创建静态 IP，选择同区域的目标实例并绑定。
   默认动态公网 IPv4 会随停止/重新启动改变，静态 IP 用来稳定域名指向。
   见 [Lightsail 静态 IP](https://docs.aws.amazon.com/lightsail/latest/userguide/lightsail-create-static-ip.html)。
2. 在域名当前的 DNS 服务商添加 `push.example.com` 的 **A 记录 → 静态 IPv4**。
   DNS 可以继续放在现有服务商，不必迁移到 Route 53 或 Lightsail。
   若使用 Lightsail DNS zone，须在域名注册商完成对应 NS 委派；见
   [Lightsail DNS 配置](https://docs.aws.amazon.com/lightsail/latest/userguide/lightsail-how-to-create-dns-entry.html)。
3. 首次部署只配置 A 记录。只有实际启用、放通并验证 IPv6 后才添加 AAAA，避免部分客户端走不可达地址。
4. 在实例 **Networking → IPv4 firewall** 配置下表；Lightsail 使用实例防火墙界面，不是 EC2 的 Security Groups。

| 入站端口 | 来源                                                          | 用途                         |
| -------- | ------------------------------------------------------------- | ---------------------------- |
| TCP 22   | 管理者当前公网 IP；需要时勾选 Allow Lightsail browser SSH/RDP | SSH 运维                     |
| TCP 80   | Any IPv4                                                      | Caddy 证书验证和 HTTPS 跳转  |
| TCP 443  | Any IPv4                                                      | Mac 与手机访问 HTTPS 网关    |
| TCP 8092 | 不添加规则                                                    | Docker 仅发布宿主机 loopback |

启用 IPv6 时单独检查 IPv6 firewall；两组规则互不替代。删去与目标限制冲突的宽泛 SSH 规则前，
先确认仍有可用管理入口。Lightsail 防火墙允许出站，且不限制实例私网流量；因此 8092 的宿主机 loopback 发布仍然必要。
如系统启用了 UFW，也需允许相应 SSH 与 80/443 入站，不能只修改控制台规则。
依据：[Lightsail 防火墙](https://docs.aws.amazon.com/lightsail/latest/userguide/understanding-firewall-and-port-mappings-in-amazon-lightsail.html)、
[SSH 来源与浏览器连接](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-editing-firewall-rules.html)。

## 2. 准备 Apple 凭据

使用与 App 签名相同的付费开发者团队，在 Apple Developer 的 Certificates, Identifiers & Profiles →
Keys 创建启用 Apple Push Notifications service 的密钥；授权范围需包含
`com.runweave.app.native` 和目标环境。记录 Key ID、Team ID，下载 `.p8` 并保存在仓库外。
Apple 私钥只可下载一次，应同时保存受保护的备份。
操作入口见 [Apple 创建私钥说明](https://developer.apple.com/help/account/keys/create-a-private-key)。

按安装包签名的 `aps-environment` 选择授权环境，development 对应 sandbox，production 对应 production。
[真机直装脚本](../../packages/app-ios/scripts/update/pipeline.mjs)使用开发签名，Release 直装也走 sandbox。
同时核对 Info.plist 中的 `RunweaveAPNsEnvironment`。

## 3. 安装 Docker 并构建镜像

服务器只需 Docker Engine、Compose 插件、Git 和宿主机 Caddy，无需在宿主机安装 Node、pnpm 或 SQLite。
按 [Docker 官方 Ubuntu 安装步骤](https://docs.docker.com/engine/install/ubuntu/)安装 Engine、Buildx 与 Compose，
确认以下命令成功。已用于随记的 Docker 可直接复用，不重复安装或重启其他服务。

```bash
sudo docker version
sudo docker compose version
sudo docker buildx version
```

把仓库通过现有只读 Git 授权放到 `/opt/runweave-push/repo`，检出经过验证的提交，记录完整 commit SHA。
仓库地址不含 token。以该提交的唯一 tag 构建，下面的 `release-001` 需替换为实际发布标识：

```bash
cd /opt/runweave-push/repo
sudo docker build -f deploy/push-gateway/Dockerfile -t runweave-push:release-001 .
sudo docker image inspect runweave-push:release-001 --format '{{.Id}}'
```

将输出的 `sha256:...` 记录为部署镜像 ID。也可以在构建机推送镜像到私有仓库，服务器 pull 后使用
`registry/image@sha256:...`；不要把可覆盖的 latest tag 作为发布身份。
构建机与服务器架构须匹配。Mac 构建供 x86_64 Lightsail 使用时，显式使用
`docker buildx build --platform linux/amd64 --load ...`，或在目标服务器构建。

镜像按[Dockerfile](../../deploy/push-gateway/Dockerfile)安装 Node 22、依赖并编译 Linux SQLite 原生模块；
复制 shared、config-node 和网关代码。专用 Dockerfile.dockerignore 限定上下文，不把私钥、本机配置或工作区资料送入构建。
当前入口使用 tsx，镜像打包时保留所需依赖。宿主机不复制 Mac node_modules。

## 4. 准备配置、持久目录并启动容器

部署文件在 [deploy/push-gateway](../../deploy/push-gateway/compose.yaml)。在仓库外创建数据和私有配置目录：

```bash
cd /opt/runweave-push/repo
sudo install -d -m 755 /srv/runweave-push
sudo install -d -m 700 -o 1000 -g 1000 /srv/runweave-push/data
sudo install -d -m 700 /srv/runweave-push/private
sudo cp deploy/push-gateway/deployment.env.example /srv/runweave-push/deployment.env
sudo chmod 600 /srv/runweave-push/deployment.env
```

镜像以 UID/GID **1000:1000** 运行。将 Apple `.p8` 安全上传并安装为
`/srv/runweave-push/private/apns.p8`，owner `1000:1000`、权限 `600`。
根据 [settings.example.yaml](../../deploy/push-gateway/settings.example.yaml) 创建
`/srv/runweave-push/config/settings.yaml`。目录权限 `700`、文件权限 `600`，owner 均为
`1000:1000`。填写 `services.pushGateway` 的 APNs 标识、管理员凭据与容器内路径。
管理员 token 使用独立随机值；`.p8` 仍通过 Compose secret 挂载，不写进 YAML。
配置目录可写，用于私有备份及同一用户的 Stable owner 锁；服务不会改写 APNs 私钥。

用 `sudoedit /srv/runweave-push/deployment.env` 填入镜像 ID 和真实绝对路径：

```dotenv
PUSH_GATEWAY_IMAGE=sha256:REPLACE_WITH_LOCAL_IMAGE_ID
PUSH_GATEWAY_HOST_PORT=8092
PUSH_GATEWAY_DATA_DIR=/srv/runweave-push/data
PUSH_GATEWAY_APNS_KEY_FILE=/srv/runweave-push/private/apns.p8
PUSH_GATEWAY_CONFIG_DIR=/srv/runweave-push/config
```

该文件只保存镜像引用和路径；不要加入 Apple 私钥内容或管理员 token。容器内部固定监听 0.0.0.0:8092，
Docker 只把它发布到宿主机 127.0.0.1:8092。SQLite 写入 `/data`，对应上述宿主持久目录。
根文件系统只读，临时缓存写入 tmpfs。不要更改镜像用户来绕过数据目录权限错误。

后续所有 Compose 命令都使用同一 project、env-file 和 compose 文件。以下 shell 函数仅为缩短命令，
新 SSH 会话需重新定义，并把仓库检出保持为对应发布版本：

```bash
push_compose() {
  sudo docker compose --project-name runweave-push \
    --env-file /srv/runweave-push/deployment.env \
    -f /opt/runweave-push/repo/deploy/push-gateway/compose.yaml "$@"
}
push_compose config --quiet
push_compose up -d --wait gateway
push_compose ps
curl --fail http://127.0.0.1:8092/health
```

Compose 配置 `restart: unless-stopped`；手动 stop 后需要显式 up/start 才恢复。
容器 healthcheck 失败本身不会触发 Docker 重启，需监控处理。
本服务直接调用 Apple，不需要配置 AWS access key、SNS 或 IAM 调用凭据。

## 5. 配置域名 HTTPS

Caddy 使用[官方 Ubuntu 安装方式](https://caddyserver.com/docs/install#debian-ubuntu-raspbian)；
若随记已使用同机 Caddy，直接添加站点并 reload，不另起一个占用 80/443 的代理。
这里假设 Caddy 在宿主机；若已有 Caddy 也在容器中，应通过共用 Docker 网络访问网关服务名，不能使用该容器内的 127.0.0.1。

先用 `dig +short A push.example.com` 核对静态 IP，用 `dig +short AAAA push.example.com` 排除错误 IPv6。
将以下站点块加入 `/etc/caddy/Caddyfile`；替换域名，保留同机其他站点：

```caddyfile
push.example.com {
    @admin path /admin /admin/*
    respond @admin 404
    reverse_proxy 127.0.0.1:8092
}
```

Caddy 负责申请和续期公开证书；不需要给 iPhone 安装本机 CA，也不需申请 Lightsail 负载均衡器证书。
证书签发依赖域名解析、80/443 入站和证书服务出站可达，见
[Caddy Automatic HTTPS](https://caddyserver.com/docs/automatic-https)。

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
curl --fail https://push.example.com/health
curl -sS -o /dev/null -w '%{http_code}\n' https://push.example.com/admin/status
```

health 预期返回 `{"ok":true}`，公网 `/admin/status` 预期为 `404`。
从 Mac 以及手机蜂窝网络再次访问 HTTPS health；服务端 curl 成功不能证明外部防火墙已放通。
请求不应依赖私有 CA 或 `--insecure`。health 只证明进程和入口可用，不证明 Apple 接受或手机收到通知。

## 6. 授权 Mac 和启用手机

先更新 Mac Backend 到本次通用接口版本。按[给一台 Mac 授权](../../packages/push-gateway/README.md#给一台-mac-授权)
取得目标 profile 的 hostId。在 Lightsail 上暂时停止网关，再运行一次性管理容器，替换真实 hostId：

```bash
(
  set -eu
  umask 077
  sender_file=$(mktemp "$HOME/runweave-sender.XXXXXXXX")
  printf '凭据文件 %s\n' "$sender_file"
  trap 'push_compose start gateway' EXIT
  push_compose stop gateway
  push_compose run --rm --no-deps -T gateway src/admin.ts add-host YOUR_HOST_UUID sandbox --instance stable --config-dir /config > "$sender_file"
)
```

管理容器使用相同镜像、挂载目录和秘密文件，不发布宿主端口。写入操作只允许在网关停止时执行，避免争用数据库独占锁。

确认授权成功并核对网关健康状态。凭据文件末行是发送凭据，通过安全通道传到目标 Mac。
换机或新建实例后，从已认证的 `GET /api/device/status` 读取新 hostId 并单独授权，保留旧设备身份。
以新凭据请求网关 `GET /v1/sender`，核对 hostId 和 environments 后，将以下字段合并到目标实例已有
`settings.yaml`（Stable 为 `~/.runweave/settings.yaml`，目录 0700，文件 0600），保留其他配置。

```yaml
services:
  pushSender:
    hostId: YOUR_HOST_UUID
    gatewayURL: https://push.example.com
    senderToken: YOUR_HOST_SENDER_TOKEN
```

三项须一起保存。旧 `device-monitor/push.json` 和环境变量只用于显式迁移或导入。
按[实例配置 CLI](../cli/configuration.md)执行 `rw config reload --instance stable --profile local --json`，
确认 `consumers["services.pushSender"]` 为 `applied` 且版本匹配。确认保存后删除凭据临时文件。
APNs 私钥仅留在网关，凭据不进命令参数、日志或仓库。

在 iPhone 上把已登录的 Runweave 切到前台，允许通知。手机自动注册任务、终端回复、未读角标和提问提醒。
检查 `terminal-reply` 已同步并确认，再[从手机提交一轮终端输入](../architecture/terminal-completion-notifications.md#手机输入的回复推送)验证横幅。
低电量提醒独立手动开启。
如果之前绑定了本机试运行网关，先在旧网关可达时关闭提醒，完成撤销，再切换 URL 并重新启用；
无需迁移试运行数据。完成后停止旧试运行网关的自动启动，避免误用旧地址。

Backend 将订阅同步状态绑定到网关 HTTPS origin。切换 origin 后，或升级遇到未记录网关的旧订阅，
会持久化新的订阅版本并重新注册；旧确认状态和撤销凭据不跨网关沿用。注册失败保持 pending，
后续重试复用该版本；注册成功后仍需手机回到前台同步并确认，才能恢复投递。
相同 origin 的正常重启不重复注册。此保护不撤销旧网关上的订阅，不能替代上面的旧网关撤销流程；
相同 origin 下替换或清空网关数据库也不属于地址变更，仍须按部署恢复流程处理。

须分别核对签名、Apple 密钥授权及 sender 环境。
真实设备需验证锁屏横幅、前台接收与点击路由，见[电量推送验收计划](../testing/app/mac-battery-alerts.testplan.yaml)。
不要通过改正式 profile 的电量样本或去重记录来制造告警。
其他业务的接入方式见[通用通知接口](../../packages/push-gateway/README.md#接入其他通知业务)。

## 7. 运维、备份和升级

日常管理与随记一样使用 Compose；只操作 `runweave-push` project：

```bash
push_compose ps
push_compose logs --tail=100 gateway
push_compose exec -T gateway node --import tsx src/admin.ts status --instance stable --config-dir /config
push_compose restart gateway
df -h /srv/runweave-push/data
```

管理员 status 只访问容器内 HTTP，不创建第二个数据库 writer，也不打印 token。
日志已限制为 3 个 10 MB 文件；外部监测 HTTPS health，关注 unhealthy、反复重启和磁盘空间。
health 不检查 APNs 凭据，仍需保留手机端到端验收。

**备份：**先 `push_compose stop gateway`，确认容器正常退出，再完整备份 `/srv/runweave-push/data/`，
包含 SQLite、WAL、撤销与去重状态；同时备份 private 目录、deployment.env、Compose 文件、Caddy 配置和代码 SHA。
备份含密钥与凭据，保存到实例之外的受控位置。完成后 `push_compose up -d --wait gateway` 恢复服务。
不要只复制运行中的 state.sqlite，也不要用 `down -v` 或清空数据目录作为升级步骤。

Lightsail **Snapshots** 的自动快照可作为额外恢复点。当前保留最近 7 个自动快照，需要长期保留时选择 Keep
转成手动快照；删除实例前保留所需手动快照。参见
[自动快照设置](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-configuring-automatic-snapshots.html)。
整机快照不替代停写后的应用备份；手动快照入口见
[Lightsail 实例快照](https://docs.aws.amazon.com/lightsail/latest/userguide/lightsail-how-to-create-a-snapshot-of-your-instance.html)。

**升级：**先准备并验证新镜像，记录现用镜像 ID，停容器并完成上述备份；修改 deployment.env 的镜像引用后执行：

```bash
push_compose config --quiet
push_compose up -d --wait --force-recreate gateway
curl --fail https://push.example.com/health
push_compose exec -T gateway node --import tsx src/admin.ts status --instance stable --config-dir /config
```

验证原订阅仍在并完成真实通知检查。同 schema 镜像回退只切镜像，不恢复旧数据库；旧快照可能丢失后续撤销记录。
更换 Lightsail 实例时先关闭旧网关及自动启动，再恢复同一份数据、权限和配置到新实例，重新绑定静态 IP。
不能同时运行两份持有相同状态的副本；本机锁不能协调跨机器容器。

## 统一未读总数升级

Mac Dock 通过只读授权查询手机使用的同一份网关总快照。部署顺序为：

1. 按上面的停机备份流程保留现有 SQLite，升级网关，保留原 host、订阅与计数数据。
2. 升级作为桌面授权入口的 Backend，使有效 Electron 登录可以发现同用户的手机未读订阅并换取 5 分钟只读凭据。
3. 更新桌面客户端。连接页显示同步状态；稳定运行每 2 秒仅查询一次网关。iOS 沿用已有总数查询和 APNs 接口。

所有 Backend 的手机订阅须使用同一网关和手机安装/环境。多个不同目标会显示来源冲突，不自动合并。
首次注册的 host 尚未上报时，新旧总数查询返回 409，APNs 暂不发布部分总数；已取得的数值继续保留。
这不影响离线 host 已经上报的贡献，也不会修改终端的已读状态。

reader 为现有 schema 2 的可选字段，只持久化摘要与有效期，无需清库或重新订阅。
上线验收按[跨端未读计划](../testing/app/unified-unread-gateway.testplan.yaml)分别检查桌面、手机前台和后台 APNs；
本地 `--unread` 集成检查不代表真实手机已显示。
回退桌面可以恢复旧的各 Backend 计数方式。回退网关时保留当前数据库，旧网关不提供 reader 接口，
新桌面会显示同步不可用；不要默认恢复旧数据库备份，否则可能丢失后续撤销和计数状态。

## 常见问题

| 现象                       | 优先检查                                                                      |
| -------------------------- | ----------------------------------------------------------------------------- |
| 域名无法访问或证书签发失败 | 静态 IP、A/AAAA、Lightsail 两组防火墙、UFW、80/443 是否被其他代理占用         |
| HTTPS 返回 502             | Compose ps/logs、容器 health、宿主机 127.0.0.1:8092、Caddy 所在网络           |
| SQLite 或秘密文件权限错误  | 宿主数据目录与秘密文件是否为 UID/GID 1000:1000；父目录可由 Docker daemon 访问 |
| 镜像无法启动或原生模块错误 | 镜像 CPU 架构是否匹配，是否误用了 Mac node_modules，查看退出日志              |
| Unsupported gateway state  | 是否误用了旧试运行数据库；保留原目录，首次上线使用新空目录                    |
| health 正常但不提醒        | Mac 实际进程环境、hostId、订阅确认、通知权限、APNs 环境，以及是否有新事件     |
| accepted 但没有横幅        | accepted 仅表示 Apple 接受，继续核实手机通知设置和收件证据                    |

## 可选：本机开发验证

准备 Node.js 22 和仓库指定的 pnpm，按网关说明安装依赖。运行前可检查本机原生 SQLite 模块：

```bash
pnpm --filter @runweave/push-gateway exec node --import tsx -e \
  "import('better-sqlite3').then(({default:D})=>{const db=new D(':memory:');db.close()})"
```

此节不是 Lightsail 部署的前置步骤。Mac 调试使用本用户唯一的 `~/.runweave/settings.yaml`，
在 `services.pushGateway` 中设置独占数据目录、APNs 文件绝对路径、Key ID/Team ID 及管理员凭据。
不要在同一用户下另造 Stable 配置根；测试通过 Dev Session 的显式身份与私有目录隔离。
文件为 `600`、目录为 `700`。使用本机 Node 启动已构建的对应版本：

```bash
pnpm --filter @runweave/push-gateway exec node --import tsx src/index.ts --instance stable
```

需要常驻时用用户 LaunchAgent 管理同一个命令，指定绝对 Node 路径、网关包的 WorkingDirectory、
独立日志路径和 `RunAtLoad`。不要同时保留手动进程和 LaunchAgent；同一数据目录只允许一个实例。
LaunchAgent 登录后运行，不保证退出登录或 Mac 休眠期间可用。

网关地址必须是手机和 Mac 都可访问、证书受信任的 HTTPS origin。
`https://localhost` 在手机上指向手机自身，不能用作跨设备地址。局域网部署可以使用固定 LAN 地址
和私有 CA，给 Mac 的 Node 进程配置 `NODE_EXTRA_CA_CERTS`。手机直接访问网关的备用撤销流程
需要在 iPhone 安装、信任对应根证书；通过 Backend 注册、关闭提醒及通过 Apple 接收推送不依赖该信任。
不要关闭 TLS 校验。私有 CA 的客户端信任要求见
[Caddy 本地 HTTPS](https://caddyserver.com/docs/running#local-https-with-systemd)。
这条路径只覆盖可达的局域网；需要手机蜂窝网络访问时，使用可达的公网域名入口。

Mac 上需用桌面 App 自带的 Node 复核连接，系统 Node 或 curl 成功不能替代这一检查。
若 `.local` 名称连接超时，可使用已包含在证书 SAN 中的固定局域网 IP；地址变化时须更新配置。
