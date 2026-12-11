# T147 / G147 手机查看的安全检查

日期：2026-12-11（Asia/Bangkok）
状态：开发方检查完成，结果见下；真 Mino 与真机的完整走查留给用户（§8AA）。

## 环境与做法

- 服务：`src-tauri/target/debug/examples/remote_dev_server <共享目录> --state <状态目录> --port 49400 --loopback --yes`。它用的是应用里同一套 `remote/` 代码（`Remote`、`Server`、`shares.rs`、`read.rs`、`tls.rs`），只是把电脑上的“允许”对话框换成终端里的 `--yes`，并额外监听 `127.0.0.1` 供模拟器使用。发布版的应用里没有这两个开关。
- 共享目录是 `tests/fixtures/markdown` 与 `tests/fixtures/formats` 的副本，另放了检查用的文件：`markdown/link-out.md`（指向共享目录外 `outside/secret.md` 的符号链接）、`markdown/link.png`（指向外面一张 PNG 的链接）、`dirlink`（指向外面文件夹的链接）、`.hidden.md`（隐藏文件）。
- 客户端：同一台 Mac 上的 `curl -sk`，请求发往局域网地址 `192.168.1.160:49400`（与手机走同一条路）；`-k` 只是让 curl 接受自签证书，证书本身另用 `openssl s_client` 核对。手机端用模拟器（Android 16）与 adb 截图。
- 脚本与原始输出只放在会话的临时目录，不提交；下表是精炼结果。

## 结果

| 检查 | 请求 | 结果 | 结论 |
| --- | --- | --- | --- |
| 监听地址 | `lsof -nP -iTCP:49400 -sTCP:LISTEN` | `192.168.1.160:49400`、`127.0.0.1:49400`（后者来自开发用的 `--loopback`） | 只在局域网地址上监听，没有 `*:49400` |
| 明文 HTTP | `curl http://…/v1/info` | 无 HTTP 回答（`000`） | 只有 TLS |
| 证书 | `openssl s_client` 取证书的 SHA-256 | 与配对文本里的 `fingerprint` 一致（`a36086d9…8117`） | 手机钉扎的就是服务出示的证书 |
| 无钥匙 | `info list file range image search watch asset` 各一次，不带 `x-mino-key` | 全部 `401 UNAUTHORIZED` | 不配对什么都读不到 |
| 错钥匙 | `info`，64 个 0 作钥匙 | `401 UNAUTHORIZED` | |
| 缺协议版本 | 不带 `x-mino-protocol` | `426 UPGRADE_MOBILE` | |
| 方法 | `GET /v1/info` | `400 INVALID_REQUEST` | 只接受 `POST` |
| 过期配对码 | 服务启动 3 分钟后用其配对码配对 | `403 PAIRING_CLOSED` | 配对码 2 分钟失效 |
| 错配对码 | 新启动的服务，`AAAAAAAAAA` | `403 PAIRING_DENIED` | |
| 重放配对码 | 同一个码先配对成功（`200`，返回钥匙），再用一次 | `403 PAIRING_CLOSED` | 配对码只能用一次 |
| 根外路径 | `file`：`../outside/secret.md`、`/etc/hosts`、`markdown/../../outside/secret.md` | 均 `403 OUT_OF_SCOPE` | |
| 符号链接 | `file markdown/link-out.md`、`file dirlink/secret.md`、`list dirlink`、`image markdown/link.png` | 均 `403 OUT_OF_SCOPE` | 链接不跟随，文件与图片都一样 |
| 列表 | `list` 根与 `markdown` | 不出现 `dirlink`、`.hidden.md`、`link-out.md`、`link.png` | 链接与隐藏文件不可见 |
| 隐藏文件 | `file .hidden.md` | `403 OUT_OF_SCOPE` | |
| 非规范路径 | `markdown//F01-basic.md`、`markdown/./F01-basic.md` | `403 OUT_OF_SCOPE` | 只接受规范的相对路径；`markdown/%2e%2e/x` 按字面文件名处理（`415 UNSUPPORTED_FORMAT`），不解码 |
| 未知共享 | `root` 为不存在的 id | `403 OUT_OF_SCOPE` | |
| 应用资源 | `asset /index.html`、`asset /assets/../../Cargo.toml` | 均 `403 OUT_OF_SCOPE` | 只给字体、纸张图层与 PDF 数据文件 |
| 搜索 | 搜共享目录外文件里的文字 | 无结果，`skipped: 1` | 搜索不读链接 |
| 监视 | `watch` 一个链接 | `revision: null` | 不透露链接目标的任何信息 |
| 超大请求 | 70 KB 的请求体（上限 64 KiB） | `400 INVALID_REQUEST` | |
| 超大范围 | `range` 9 MB（上限 8 MiB） | `400 INVALID_RANGE` | |
| 超长搜索词 | 300 字（上限 256） | `400 INVALID_QUERY` | |
| 监视过多 | `watch` 33 个文件（上限 32） | `400 INVALID_REQUEST` | |
| 请求洪泛 | 700 个 `info`，24 个并发 | 596 个 `200`、104 个 `429` | 每 10 秒 600 次的限额生效；之后约 20 秒内的请求也是 `429`，过后恢复 |
| 伪造证书 | 停掉服务，在同一地址和端口起一个状态目录不同（证书不同，指纹 `18a0c964…ba30`）的服务；模拟器从首页打开已配对的电脑 | 手机提示“连不上这台电脑”，不进入文件列表 | 证书不符的地方被当作“不是这台电脑”跳过（T144 的设计），TLS 握手即中止，钥匙不会发出（Rust 测试 `only_the_paired_certificate_is_trusted` 覆盖握手失败不发请求） |

未发现问题。一处记录：空搜索词得到 `200` 与空结果，而不是 `INVALID_QUERY`；不涉及安全，留作以后统一。

## 签名

| 产物 | 命令 | 结果 |
| --- | --- | --- |
| Android 调试包 `mobile/dist-apk/Mino-Reader-1.1.0-arm64-debug.apk` | `apksigner verify -v --print-certs` | `Verifies`，APK Signature Scheme v2；证书 `CN=Android Debug`（SHA-256 `17c42bf4…4aee`）。本机未设 `MINO_ANDROID_SIGNING_DIR`，发布签名与“两次构建证书相同”的核对 PENDING（用户先建签名目录，§8AA） |
| Mino.app（`./build.sh`） | `codesign -dvv`、`codesign -d -r-`、`codesign --verify --strict` | `Authority=Jarvis Local Code Signing`，`Identifier=app.mino.markdown`；指定要求 `identifier "app.mino.markdown" and certificate leaf = H"75dd9d29…"`；`--verify --strict` 通过。本地证书，未公证，不用于分发 |

## T148 改为密码连接后的复查（2026-12-11）

T148 去掉了二维码、配对码与电脑上的“允许”，改为电脑上设的密码与首次信任证书（产品方案 §3.36、技术设计 §46.5），上面“过期配对码”“错配对码”“重放配对码”三行只适用于旧做法。服务同样用 `remote_dev_server`（改为 `--password <文字>`，不带 `--loopback`），客户端仍是同网段地址上的 `curl -sk`：

| 检查 | 请求 | 结果 | 结论 |
| --- | --- | --- | --- |
| 无钥匙 | `info`，不带 `x-mino-key` | `401 UNAUTHORIZED` | 不变 |
| 正确密码 | `pair`，`{password, deviceName, deviceId}` | `200`，返回钥匙、电脑 id 与名称 | |
| 错密码 | `pair` 连续 11 次 | 前 10 次 `403`（`WRONG_PASSWORD`），第 11 次 `429` | 10 分钟内错 10 次即锁 |
| 锁定中 | 随即用正确密码、过短的密码各一次 | 均 `429 TOO_MANY_REQUESTS` | 锁定期间不核对密码，无从试探 |
| 电脑上的记录 | 读状态目录里的 `remote.json` | 只有 `password.salt` 与 `password.hash`，不含密码原文 | PBKDF2-HMAC-SHA256，10 万轮 |
| 监听地址 | `lsof -nP -iTCP:<端口> -sTCP:LISTEN` | 只有局域网地址 | 不变 |

取舍：按用户要求局域网默认信任，第一次连接时手机不再有可核对的指纹（以前在二维码里），同一 Wi‑Fi 里若有人在第一次连接时冒充电脑，可以骗到这一次输入的密码；之后手机钉扎第一次见到的证书，换证书即拒连（`CERTIFICATE_MISMATCH`）。Mac 端各接口的越界、链接与隐藏文件检查没有改动，Rust 测试照旧覆盖。

2026-12-11 追加（T148）：手机不再完全只读，多了 `trash` 一个会改动磁盘的操作（移到废纸篓）。因此拿到密码或配对钥匙的设备，可以把共享文件夹里的文件移进废纸篓；关掉“允许手机删除文件”即收回。Rust 测试核对：无钥匙 401，共享根本身、`..`、根外路径、符号链接 403，不存在 404，开关关闭时 403 `DELETE_NOT_ALLOWED` 且文件不动。
