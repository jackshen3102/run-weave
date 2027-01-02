# Runweave Link 单机部署

已在可信线路登录的 iPhone 可通过 Hub 和加密局域网线路访问 Mac，应用权限与 IP 直连一致。首版限一台 Mac，默认关闭。Hub 不接收手机登录密码、Mac 私钥或 Backend 登录凭据。手机连接的 TLS 在 Mac 结束，Hub 可以看到时序、地址和流量大小。

## 上线前提

- 先确认主机提供方允许此用途。使用阿里云轻量服务器时须核对[使用限制](https://help.aliyun.com/zh/simple-application-server/product-overview/usage-notes)，不要假定个人用途豁免。未确认时限隔离联调。
- 准备两个指向同一台云主机的 DNS 记录，示例为 `hub.example.com` 和 `mac.example.com`。云主机需要独占的 TCP 443 入口、支持 stream 和 ssl_preread 的 Nginx 及 Docker Compose。域名使用 DNS 直连，不经过终止 TLS 的 HTTP 代理。保留现有管理通道，不对外开放 29443、29444 或 Backend。
- 两个域名分别签发系统信任的 TLS 证书，建议通过 DNS 验证。私钥分别在 Hub 和 Mac 生成，不能共用通配证书私钥。证书文件为叶证书在前的 PEM 完整链。Mac 使用 P-256 或 RSA 2048 等受支持密钥。
- 需要含本次变更的 macOS arm64 Stable Backend、桌面与 iOS App。已配置额外 tunnelAuth 的 Backend 不启动 Link，原鉴权保持生效。手机先在可信线路完成登录和电脑身份绑定。

## Mac 接入配置

在 Stable 实际的 `storage.browserProfileDirectory` 下新建 `link/`。下面命令在该 profile 目录执行一次。目录已存在时先检查现有配置，不覆盖密钥。

```sh
(
  set -eu
  umask 077
  mkdir link
  cd link
  openssl rand -hex 32 > token
  tr -d '\r\n' < token | openssl dgst -sha256
  cat > profile.json <<'JSON'
{"deviceId":"personal-mac","hubOrigin":"https://hub.example.com","publicOrigin":"https://mac.example.com"}
JSON
)
```

把域名改为真实值，origin 不带路径或尾斜杠。需要自动加密直连时，在 profile.json 再加一个可选字段 `"lanOrigin": "https://192.168.1.20:29445"`。换成 Mac 实际的私有 IPv4 地址和空闲端口，建议给 Mac 保留 DHCP 地址。Link 只绑定该地址，端口不可做公网映射。手机使用扫码时保存的 Mac 域名和公钥校验证书，再核对电脑签名。切换 Wi-Fi 后地址不可用时会尝试 Hub。关闭 Link 会同时关闭该加密直连端口，原 Backend 的 IP 地址和端口不变。

将手机入口域名的证书链保存为 `link/mac.pem`，私钥保存为 `link/mac.key`。使用当前 Backend 账户持有目录和文件，目录权限 700，私钥和 token 权限 600，使用普通文件。仅将上面输出的 64 位十六进制摘要填入云端配置。不要把 token、私钥、用户配置目录放入仓库或镜像。

## 云端

1. 在云端创建 `/etc/runweave-link/`，把 [Hub 配置样例](hub.example.json) 复制为其中的 `hub.json`，替换摘要和手机入口域名，核对设备 ID。把控制域名证书链和私钥分别放在该目录的 `hub.pem` 和 `hub.key`。目录只读挂载至容器内的 `/etc/runweave`，确保容器 UID 65532 可读取，其他用户无权读取私钥。
2. 在仓库根目录运行以下命令。样例监听地址用于容器内部，宿主机只发布到回环。直接运行 Linux 二进制时须将两个监听地址都改为 127.0.0.1 并使用宿主机证书路径。
   ```sh
   docker compose -f deploy/runweave-link/compose.yaml config --quiet
   docker compose -f deploy/runweave-link/compose.yaml up -d --build
   docker compose -f deploy/runweave-link/compose.yaml ps
   ```
3. 在 [Nginx 示例](nginx-stream.conf.example) 中替换两个域名，将内容包含在顶层 `stream {}` 中。先检查已有 443 监听和模块，再执行 `nginx -t` 并重载。控制域名转至 29444，手机域名转至 29443，两者都保留原 TLS。不要附加 PROXY protocol 或在 Nginx 上配置手机证书。
4. 确认服务在线后，在本机桌面设置的「外网访问」启用并显示二维码。手机在原电脑「连接线路 → 添加线路 → 扫描 Hub 线路」保存，验证成功后启用自动选路。配有 lanOrigin 时优先加密直连，失败时尝试 Hub。可以手动固定任意线路。二维码含地址、电脑身份和证书公钥指纹，不授予登录权限。自动选路在存在 Hub 时只考虑 HTTPS，切回 HTTP 局域网需手动固定。

## 验证与维护

在装有 pnpm 工作区依赖、Go 1.26+、OpenSSL 和可用 node-pty 的 Mac 上，从仓库根目录运行。回环端口 29443 和 29444 需要空闲。验证会创建临时证书和独立登录态，使用固定的字符转换程序测试 PTY，不接入个人终端。

```sh
(cd go/link && go mod verify && go vet ./... && go build ./...)
node backend/scripts/build-runweave-link.mjs
pnpm --dir backend exec tsx scripts/verify-link.mts
```

「已连接 Hub」只代表控制通道可用。「手机已验证」表示本轮有客户端通过应用凭据校验。最终按[真机验收计划](../../docs/testing/app/ios-public-mac-link.testplan.yaml)关闭 Wi-Fi，确认蜂窝网络收发、恢复和断开。

## 权限边界

- 首次登录和凭据失效后的重新登录使用可信线路。Hub 二维码只绑定线路，公网拒绝密码登录、扫码登录、内部接口和本机管理。独立 RemoteDesk 仍按原有配对方式连接。
- Mac Link 只转到本机固定 Backend。已登录手机可以读写文件、执行指令、创建终端和访问电脑本地网页，具体权限由 IP 直连使用的 Backend 路由决定。请将手机登录态视为可执行命令的凭据。转发请求始终标记为远程，无法代替电脑授予本机专属许可。
- 新增业务接口复用受鉴权的 `/api/` 路由，无需在 Link 登记路径、参数和请求体。身份探测和令牌刷新使用独立校验。终端和事件 WebSocket 使用短票，电脑本地网页连接要求应用会话，HTML 和视频预览使用资源票据。新增传输类型或请求头时运行上面的验证命令，CI 会核对 iOS 源码中的接口域、请求头和 WebSocket。
- 同步升级 Mac Backend 和随包 Link，更新 iOS 以使用浏览器和固定证书的媒体预览。Hub 转发协议和已保存的配对信息不变。
- 更新证书后重启对应端。Mac 先关闭外网访问，再替换文件并开启。更换 Mac 公钥后需删除手机旧 Hub 线路及其配套加密直连线路并重新扫码。控制凭据轮换需同步替换云端摘要和 Mac 的 token。
- 停用时先关闭桌面开关并验证存量连接断开，再撤销服务器入口并执行 `docker compose -f deploy/runweave-link/compose.yaml down`。遗失手机时同时撤销 Backend 登录会话。仅删除手机上的线路无法撤销已发放凭据。
