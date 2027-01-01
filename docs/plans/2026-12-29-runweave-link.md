# Runweave 第一阶段 · iPhone 从外网访问自己的 Mac

出门后，iPhone 关掉 Wi-Fi，用蜂窝网络打开原来那台 Mac 的已有终端，能看见实时输出、发送一次输入，断网重连后仍回到同一终端，且输入只执行一次。

**推荐 A，直接做 Runweave Hub + Mac Link。** 一台云主机承载 Hub，Mac 主动连接，手机直接使用 Runweave。第一阶段不走反向 SSH，也不依赖现有 SSH 主机配置、VPN 或独立组网 App。业务数据与终端留在 Mac，手机保留原登录凭据，云端只做连接管理和密文转发。先接一部已登录的 iPhone 和一台保持唤醒的 Mac。域名用示例值。方案基于 main `5cce0e1a`。

**首版进展**　Hub 与 Mac Link 已在 Linux x86_64 和 Mac arm64 之间通过隔离联调，包含身份探测、终端事件和测试 PTY。后续本地验证覆盖刷新凭据和 Hub 重启。实际接入使用 [profile 配置和部署说明](../../deploy/runweave-link/README.md)，私钥和接入文件仅在本机维护，桌面提供开关和线路二维码。已用临时证书和限定来源的公网 443 入口，按局域网、Hub、局域网的顺序验证同一个 Mac Stable 临时终端。公网测试使用指定 IP，仍需验证正式 DNS、容器部署和 iPhone 蜂窝网络。下列清单作为完整验收目标保留。

### 实现语言与进程边界

**Hub 和 Mac Link 都用 Go（Golang），同一个 Go module 编译出两个独立程序。** GoLand 可以直接打开 `go/link/`。Go 工具链仅在构建时需要，最终用户不用安装 Go 或 IDE。

| 进程                  | 实现与交付                                              | 职责                                                                 |
| --------------------- | ------------------------------------------------------- | -------------------------------------------------------------------- |
| 阿里云 `runweave-hub` | Go，按服务器实际 Linux 架构构建，使用多阶段 Docker 镜像 | 控制连接、设备注册、流配对、加密字节转发。镜像无需 Node.js           |
| Mac `runweave-link`   | Go，首版 darwin/arm64，随 Stable 桌面包分发             | 主动建立 WSS、处理网络重连、终止手机 TLS、过滤请求并转给本机 Backend |
| Mac Backend 和桌面    | 原有 TypeScript / Node.js 与 Electron                   | Backend 管理 Link 子进程、应用鉴权与业务；桌面提供设置和状态         |
| iPhone                | 原有 Swift / URLSession                                 | 线路选择、证书与电脑身份验证、终端恢复                               |

两个 Go 程序共享控制消息与流封装，使用 Go 标准库 `net/http`、`crypto/tls`、`context` 和支持二进制流及取消的 WebSocket 库。Link 独立进程增加了打包、签名、版本兼容与异常退出处理成本，换来云端和本地复用同一份传输实现。手机继续使用现有 HTTP 和 WebSocket 接口。

## 1. 三种方案

| 选项                      | iPhone 侧                                            | 云端与维护成本                                                                                                             | 选择条件                                                             |
| ------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **A · Hub 转发加密连接**  | 保留原 API 和选路，新增受信任的外网线路              | 云上只维护 Mac 在线状态及流映射。Mac 管理自己的证书，手机校验公钥。开发量中等                                              | **推荐**，符合自建、云端只转流量和手机直接打开 App 的目标            |
| B · Hub 做 HTTPS 反向代理 | 可先复用现有 HTTPS 地址录入                          | Mac 同样主动连 Hub。手机 TLS 在云上终止，Hub 再通过 WSS 发给 Mac。证书集中管理、接入快，但云进程能看到令牌、命令和终端内容 | 仅在接受云主机拥有完整业务信任时采用，避免先做一套随后丢弃的业务协议 |
| C · 现成私网组网          | 两端另装 Tailscale，手机启用组网，原电脑添加私网地址 | 无需自己的域名和云实例，要求 Mac 有受控的私网入口。直连失败时依赖可用中继                                                  | 若只要个人尽快能用或云产品不支持中转，可作为替代                     |

借鉴 [Persona Link 的控制流与数据流](https://github.com/nwverse/persona/blob/423740aa2f7ba2ac26e3efb032f2267b204541cd/docs/operations/link.md#L159-L200)。Persona 的 Hub 持有应用状态，Runweave 已有 Mac Backend，没必要在云上再建一个。A 的 Hub 不解析用户 HTTP，不开业务数据库，不把 SSH 作为第二层隧道。C 参考 [Tailscale 连接机制](https://tailscale.com/docs/reference/device-connectivity)。

**部署决策与设计分开。** [阿里云轻量使用说明](https://help.aliyun.com/zh/simple-application-server/product-overview/usage-notes)和 [ECS 使用说明](https://help.aliyun.com/zh/ecs/user-guide/usage-notes)均列有“禁止使用…实例做流量穿透服务”，未见明确自用豁免。实际接入前应核对所购产品、个人单用户反向访问是否获准，以及所选地域域名、备案和端口条件。可向云商描述“只有本人一部手机访问本人 Mac 的 Runweave 服务，不对外提供代理，服务器做 TCP 转发，Mac 主动建立 WSS 连接”。若不支持，直接用 C 或把 A 放在明确支持此用途的入口。使用自研 WSS 不会自动改变服务用途。无需提供云账号密码或私钥。

## 2. 现有实现与缺口

| 已有代码                                                                                                                                                                                     | 这次怎么处理                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [私网地址规则](../../packages/shared/src/tunnels/index.ts#L32) 和 [桌面表单](../../frontend/src/features/tunnels/remote-access.tsx)                                                          | 只接受 10/8、172.16/12、192.168/16，不能填域名、公网 IP 或 127.0.0.1。保留原校验与旧配置                                                                                                       |
| [RemoteAccessChannel](../../electron/src/tunnels/remote-access.ts#L51) 和 [云上 Node 监听](../../electron/src/tunnels/reverse-relay-command.ts)                                              | 已有 SSH -R、Backend 入口过滤、存活探测。现模式在远端执行 Node，Mac 会访问云主机私网 HTTP 地址自检并比对 serviceInstanceId。公网 Mac 通常没有该私网路由。保留旧实现给私网用户，新 Hub 独立工作 |
| [iOS 选路](../../packages/app-ios/Sources/RunweaveIOS/State/ConnectionRouteResolver.swift) 和 [身份探测](../../packages/app-ios/Sources/RunweaveIOS/Services/ConnectionIdentityClient.swift) | 复用同一电脑、凭据、线路优先级、终端与草稿。现有签名证明目标身份，不能单独保护传输内容                                                                                                         |
| [终端 HTTP 和 WS 接口](../../packages/app-ios/Sources/RunweaveIOS/Services/APIClient.swift)                                                                                                  | 保留登录态、短期 WS ticket、原会话恢复协议。终端控制权等同于在 Mac 上执行命令，不能按只读接口对待                                                                                              |
| [远控独立通道](../../electron/src/tunnels/remote-desktop-channel.ts) 与 [iOS 远控边界](../architecture/remote-desktop.md)                                                                    | RemoteDesk 有独立配对、证书和权限。这里的“连 Mac”先覆盖项目、终端和 Agent 交互；不自动获得桌面画面、鼠标或键盘控制，也不代理任意 LAN 端口                                                      |

## 3. 用户看到的流程

```text
iPhone 的原有 HTTPS / WSS 连接                         内网 Mac
        │                                         ┌───────────────┐
        ▼                                         │ Link          │
 mac.example.com:443 ──► Hub 接入端 ──密文转发────►│ 本机 TLS 入口  │
                            │                     │       ↓       │
                            └── open(streamId) ──►│ 本机 Backend  │
 hub.example.com:443 ◄──── 控制 WSS 和数据 WSS ────│ 终端 / Agent   │
                                                  └───────────────┘
```

箭头中的 open 是已建立连接内的消息。Mac 发起所有通往云端的连接，手机发起到公网入口的连接；手机和 Mac 的业务数据可以双向流动。家里不用开放入站端口。

1. 云端首次配置建立一条允许的设备记录。Mac“远程访问”选择“连接 Hub”，填 Hub 地址并导入本机专用接入凭据，显示已分配的手机访问地址。Mac 的 Link 随 Backend 启动。区分“Hub 已连接”“本机服务已就绪”“手机验证成功”，只有收到手机真实的已认证业务请求后才能显示最后一项。
2. iPhone 已在可信网络登录并绑定 Mac。在同一电脑的“线路”扫描 Mac 展示的二维码，预览域名并确认。二维码只含版本、HTTPS 地址、已有电脑身份 ID 和 TLS 公钥指纹。未知电脑要求先完成可信登录，不把新增线路当作登录授权。手机离开后无需启动 VPN。
3. 选路沿用当前优先级顺序，可信局域网优先、外网第二。固定模式不自动回退。当前外网连接健康时，回家不强行打断正在使用的终端，可手动重新选择。离开可信网络时，不能因为陌生 Wi-Fi 命中了相同私网 IP 就向明文线路发凭据。首版使用公网固定模式，或仅将受 TLS 保护的可信线路加入自动候选，已有普通 HTTP 局域网线路保留手动选择。
4. Mac 睡眠、断电、Backend 停止时，公网访问不可用。云端不缓存命令或伪装在线。唤醒后 Link 自动重连 Hub；手机前台重新验证、申请新票据、恢复原终端。输入结果不确定时提示核实，不自动重试。关闭公网模式后立即释放本次通道，局域网仍可用。

## 4. 云端和 Mac 的协议

为让手机业务流与控制流分别在 Mac 和云端解密，建议在已有域名下配置两个子域，共用一个公网 IP 和 443。云上 [Nginx stream 按 SNI 分流](https://nginx.org/en/docs/stream/ngx_stream_ssl_preread_module.html)，需确认模块可用、443 未冲突、客户端发送可识别的 SNI。只接受两个配置好的名称，未知或缺失直接关闭。不能经会解密手机请求的 CDN。若只有一个可用子域，另一种布局是同域不同获准端口，控制端与手机端分别管理 TLS 密钥并保持手机端绑定。

| 入口                | 连接发起方 | TLS 在哪终止          | 谁验证谁                                                             |
| ------------------- | ---------- | --------------------- | -------------------------------------------------------------------- |
| hub.example.com:443 | Mac Link   | 云上 Hub 的 WSS 服务  | Mac 校验 Hub 证书；Hub 校验独立接入凭据并限定设备                    |
| mac.example.com:443 | iPhone     | Mac 本机的 HTTPS 入口 | 手机校验域名、证书、公钥指纹和原电脑身份；Backend 校验应用凭据及票据 |

### 控制与数据分开

1. Hub 本机管理配置保存一条 `{deviceId, publicHost, credentialHash, enabled}`，由管理员预置。接入密钥按设备随机生成，明文一次性安全交到 Mac。它仅能建立该设备的 Link，不能登录 Backend。云上无公开注册、SSH 控制或任意目的地址参数。
2. Mac 以 `Authorization: Bearer <link凭据>` 打开 `WSS /v1/link/control`，发送 `hello {v:1,deviceId}`。Hub 按凭据核对设备，分配连接代次并返回 `ready {generation,publicHost}`。同设备新代次生效时，关闭旧控制、旧流和待处理请求。凭据撤销立即关闭全部对应连接，需显式更新后恢复。控制通道只承载注册、心跳、开流与关闭通知。
3. 每条手机 TCP 连接到达时，Hub 按预设主机名找到在线 Mac。暂挂连接并暂停读取，生成 128 位随机 streamId，通过控制通道发 `open {generation,streamId}`。一条 TCP 连接对应一条流；HTTP keep-alive 可复用，终端和事件 WSS 各自独立。Mac 离线时直接关闭 TCP，手机根据现有选路处理。TLS 透传层无法返回可信的 HTTP 503。
4. Mac 确认本机 Backend 和 TLS 配置已就绪，主动开 `WSS /v1/link/stream`，用请求头传 Link 凭据、代次和流 ID。Hub 在升级前原子核对设备、代次、待处理状态和时限并一次性消费。拒绝过期、错配、重复以及撤销后的流。成功后 WSS 二进制帧搬运原始 TLS 字节，保留 ClientHello；禁止压缩与文本转码。Go Link 将数据流作为本进程 TLS 服务的连接，默认不新增可被局域网访问的监听端口。可选的 lanOrigin 只绑定指定内网 IPv4，使用相同的 Mac 证书和接口范围。Hub 看不到终端明文，但能观察连接时间、地址、流量大小，也能主动断流。
5. 失败发 `open_failed {generation,streamId,code}`，端到端关闭并回收映射。任一侧异常退出立即释放对端；正常结束先排空已接收的缓冲。Hub 重启丢弃全部瞬时状态，Mac 重新注册，手机按原有 API 恢复，不尝试重放 TCP 数据或业务写入。

**起始预算，待真机调优。** 首版每设备 8 条待配对、32 条活动流，每方向缓冲上限 256 KiB，超过高水位暂停读，无法背压时关闭慢流。活动流双向应用缓冲预算最多 16 MiB，另计 TLS、内核和运行时开销。这是单设备容量设计，不是对云实例的压测结果。开流预算先取 1.5 秒，给 iOS 原有 2.5 秒身份探测留下 TLS 与响应时间。心跳 15 秒，连续两次丢失下线，重连 1 至 30 秒带抖动。公网分流层按真实来源限制建连速率，Hub 再按设备限制并发，避免未认证的公网连接耗尽 Mac。若真机冷启动耗时高，先分段测量，再决定是否预建少量备用流。

## 5. 实施顺序与安全边界

### 第一步 · 隔离环境跑通一部手机到一台 Mac

- [ ] 新增 `go/link/go.mod`、`go/link/go.sum`，在 `cmd/runweave-hub/main.go` 与 `cmd/runweave-link/main.go` 分别组装两个程序。模块下 `internal/wire` 对应版本化消息，`internal/stream` 处理双向复制、背压和取消，`internal/hub` 负责连接代次与流配对，`internal/link` 负责 Mac 拨号与本地 TLS 服务。跨进程 DTO 和版本化 JSON 样例放 `packages/shared/src/link/`，由 Go 和 TypeScript 对照同一批样例验证，Go 运行时不加载 TS。不同主版本拒绝连接，显示升级提示。
- [ ] 新增 `go/link/Dockerfile.hub`、`deploy/runweave-link/nginx-stream.conf.example` 和 `deploy/runweave-link/README.md`。公网业务仅开放 443，镜像内仅包含 Hub 和必需运行资源，证书和配置运行时挂载，容器内部端口仅在宿主机回环发布。独立低权限进程、自动重启、连接限额，保留原云运维通道。先用测试子域和隔离配置验证，不覆盖已在用入口。
- [ ] 新增 `backend/src/link/supervisor.ts`。由 `backend/src/index.ts` 在服务就绪后通过受控绝对路径启动随包的 Go Link，清理挂入 `backend/src/bootstrap/resource-scope.ts`。不通过 shell 或 PATH 查找。按行 JSON 经独占 stdin 发送 `start {v,instanceId,backendOrigin,hubOrigin,publicOrigin,deviceId,credentialRef,certificateRef}` 与 `stop`，stdout 只输出 `status {v,instanceId,state,generation,code}`。只接受当前实例的事件。凭据和私钥不进入命令行、状态或日志。
- [ ] Link 负责网络重连，Backend 只在进程异常退出时限次重启。停用先取消重启，再发 stop 并等退出，超时只回收自己启动的子进程。父进程消失时 Link 读到 stdin EOF 立即撤销所有流并退出。二进制缺失、版本不兼容或反复崩溃时仅停用公网能力并提示原因，局域网继续可用。
- [ ] 新增 `backend/scripts/build-runweave-link.mjs`，在 `electron/scripts/bundle.mjs` 与 `scripts/release/build-backend.mjs` 的 Mac 分支构建 `runweave-link`。对照原生 helper 的路径，更新 `electron/electron-builder.yml`、`scripts/electron/dist-retry.mjs` 和 `scripts/release/build-runtime.mjs` 的打包与产物检查。由 `electron/scripts/adhoc-sign-mac.js` 在外层 App 签名前检查可执行位并签名 helper。安装后按运行中 Backend 所属版本解析相邻二进制，升级与回滚必须成对切换。
- [ ] Mac 持有手机域名的证书和私钥，优先用 [DNS-01](https://letsencrypt.org/docs/challenge-types/#dns-01-challenge) 签发与自动续期，只给验证记录所需的最小权限。Hub 只持有控制域名的私钥。禁止复用通配证书私钥。控制域名证书单独续期。控制连接凭据保存在 Mac 的受限本地存储，应用设置只存引用。旧手机线路、原 SSH 隧道均无需迁移。
- [ ] 参考 [现有入口](../../electron/src/tunnels/remote-access.ts) 的路径规范化、头部清理、断开清理逻辑。后端目标只能来自本机 Stable 管理的回环 Backend；拒绝 Beta 固定凭据。不要直接转发整个 Backend 端口。Mac 本地验证 Backend 就绪。公网使用手机已有的无凭据签名探测核对本机身份，不公开完整健康详情，也不要求 Mac 回探公网。身份不符立即停用该线路。
- [ ] 在 `go/link/internal/link/policy.go` 维护精确的方法、路径和查询合同。以首页与已有终端真实请求收敛清单，先覆盖 POST /api/connection/probe、GET /api/auth/verify、POST /api/auth/refresh 和 logout、首页 overview、对应终端详情/历史、输入、WS 票据。仅允许 /ws/terminal 和 /ws/terminal-events 两类升级，按既有短票据认证。默认拒绝公网密码登录、管理、内部调试、浏览器代理、任意地址转发和未登记写操作。公网模式在 iOS 对未开放功能明确提示。不能直接复制现有 /api/\* 放行范围。
- [ ] 保留应用 Bearer、WS 票据和 [可选隧道鉴权](../../backend/src/server/tunnel-auth.ts)。清除客户端提供的代理来源头并由网关标记为转发请求，不能因上游是回环而获得本地权限。启用 tunnelAuth 时若客户端不满足额外鉴权，报告不兼容并停止开放，不关闭已有鉴权。日志只记录阶段、匿名连接 ID、时延、字节数和错误分类，剔除 query、票据和内容。

### 第二步 · 接入现有电脑和线路管理

- [ ] 在 `packages/shared/src/configuration/fields.ts` 与 `packages/config-node/src/validation.ts` 登记并校验独立设置，含 enabled、hubOrigin、deviceId、publicOrigin、credentialRef、certificateRef，默认关闭。Hub 返回的 publicHost 必须匹配本机批准的 publicOrigin。桌面新增 `frontend/src/features/tunnels/public-link.tsx`，通过受限的本机管理接口提供公网开关、状态和扫码内容。公网不开放这些管理接口。所有状态事件带代次，丢弃过期回调。
- [ ] 新增扫码合同 `{version:1, origin, identityId, tlsSpkiSha256}`。origin 只接受 HTTPS 根地址，无凭据、query、片段。指纹为叶证书 DER SubjectPublicKeyInfo 的 SHA-256，base64url 编码。绑定到电脑和规范化 origin；Mac 现场扫码，身份 ID 必须和原电脑相同。换域名或换密钥需重新批准，续期沿用同一公钥时仍验证域名与有效期。缺少密钥绑定不能静默降级为普通线路。
- [ ] iOS 以下路径相对 `packages/app-ios/Sources/RunweaveIOS/`。在 `State/ConnectionStore.swift`、`Features/Connections/ConnectionRouteEditor.swift` 和 `State/ConnectionRouteResolver.swift` 接入扫码和受保护选路。公网上线前检查旧版解码行为，旧版不能把受保护线路读取成普通 URL；为公网路由使用单独版本的存储，保留 v2 原配置用于回滚。首次添加不改变 bootstrapURL、credentialAccount 或 terminal ID。
- [ ] 新增 `Services/ConnectionTransportTrust.swift` 统一系统信任、域名验证、额外公钥匹配、拒绝重定向。覆盖 `Services/ConnectionIdentityClient.swift`、`Services/APIClient.swift` 的普通及长请求、`Features/Terminal/SessionController.swift` 和 `Features/Terminal/EventStream.swift` 各自的 URLSession。只改 APIClient 不能保证 WSS 使用相同校验。TLS 通过后执行[原有 nonce 签名探测](../architecture/app-mobile.md#电脑身份协议)，再发送已有凭据。证书、身份不符或重定向时停止该线路。信任检查参考 [Apple URLSession](https://developer.apple.com/documentation/foundation/performing-manual-server-trust-authentication)。
- [ ] 保留原有 refresh 串行和终端恢复语义。公网登录态过期且无法刷新时，明确提示回可信线路重新登录。关闭公网访问需关闭存量 socket 并撤销监听。手机丢失时撤销对应 Backend 会话并确认旧票据和活动连接失效；若现有会话撤销不能中止已升级连接，先补齐或直接停用整个公网入口。删除手机本地线路不能等同于服务端撤销。

### 第三步 · 验收与回滚

在 `go/link/` 运行 `go mod verify`、`go vet ./...` 和 `go build ./cmd/...`。分别运行 `go build -o <输出目录>/runweave-link ./cmd/runweave-link` 与 `docker build -f Dockerfile.hub -t runweave-hub:verify .`。在目标 Mac 对随包 helper 运行 `codesign --verify --strict <helper路径>` 并核对启动版本。仓库根目录执行 `pnpm --filter @runweave/shared typecheck`、`pnpm --filter @runweave/backend typecheck`、`pnpm architecture:check`，要求退出码 0。Mac 与 iPhone 的独立验收沿用[身份验证](../testing/app/ios-connection-identity.testplan.yaml)、[线路恢复](../testing/app/ios-connection-routes.testplan.yaml)，补充[公网闭环](../testing/app/ios-public-mac-link.testplan.yaml)。仅构建、Hub 显示连接成功或健康检查通过均不足以验收。

建议验证目标为真实蜂窝网络下连续使用 30 分钟，10 次重新入场至少 9 次在 8 秒内恢复原终端，单独记录固定公网与自动选路耗时。向身份错误的目标发送凭据、重复输入、跨电脑串会话均为零容忍。记录运行版本、时间、网络、同一个终端 ID、切换前后证据，避免记录真实命令。目标尚未实测。

回滚顺序为关闭 Mac 公网开关、在 Hub 撤销该设备接入凭据并确认已有流消失、撤下独立云端入口、移除外网线路，再验证原 LAN 和原终端。保留本地凭据、草稿和旧私网配置，无业务数据库迁移。代码按 Hub 与共享合同、Mac Link、iOS 信任与线路、部署说明独立提交，先默认关闭，三端都支持后再启用。

## 6. 为两台云端 Agent 留下的边界

第一阶段只把传输、目标身份和应用权限分开。未来若两个云 Agent 已经有互通网络，直接走受认证的应用 API 即可，没必要都绕回这台服务器。如果需要离线交付或双向任务，另行设计带来源、目标、权限范围、消息 ID、幂等和回执的任务接口。不得共享手机凭据或直接给另一个 Agent 终端权限。本期不做消息队列、通用设备注册中心或多 Agent 调度。
