# Share My Window

**把已经打开、保持登录状态的浏览器标签页，直接分享给另一台电脑使用。**

[English](README.en.md) · [下载 Windows 版](https://github.com/smartwang/share-my-window/releases/latest) · [运行手册](docs/RUNBOOK.md) · [MIT 许可证](LICENSE)

分享者点击「开始分享」，把链接发出去；接收者打开链接，直接点击、输入和操作。不是整台桌面的远程控制，也不需要在接收端重新登录网站。

## 体验

- **打开链接就能操作**：没有申请观看、批准控制或接管开关。
- **直接在画面中输入**：英文、中文组合输入、Enter、快捷键、纯文本和 PNG/JPEG/WebP 图片粘贴；没有独立的文字提交框。
- **每个标签页独立分享**：A 页和 B 页分别生成链接，画面、输入、视口和结束操作按页管理；未分享的 C 页继续自己使用。扩展弹窗默认管理当前页，并列出所有正在分享的标签页。
- **分享期间链接可重复使用**：接收页刷新或重新打开同一链接即可重连；每个标签页同一时刻只保留一个接收端，新连接只替换该页的旧连接。
- **画面跟随接收窗口**：横屏、竖屏和高 DPI 的页面布局与视频尺寸自动同步，并可在开始分享时选择平衡、流畅优先或清晰优先。
- **保留原标签页**：使用现有页面和会话，正常页面跳转继续共享；结束时恢复页面视口。
- **局域网开箱即用**：Rust 单一 EXE + 分享端扩展；接收端只需浏览器。默认 HTTP，TLS 可选。

![真实扩展测试中的共享画面](docs/assets/capture-demo.png)

*截图来自项目自带测试页，不含真实账号；四角色块用于验证画面完整和坐标正确。*

## 快速开始（Windows）

从 [Releases](https://github.com/smartwang/share-my-window/releases/latest) 下载并解压 Windows ZIP，运行：

```powershell
.\share-my-window.exe
```

服务默认监听 **0.0.0.0:18787**，控制台显示实际访问地址与连接令牌。Windows 会优先从已连接的以太网或 Wi-Fi 网卡识别局域网地址，并跳过 TUN、VPN、代理隧道和虚拟网卡；多张真实网卡同时在线时，可以手动指定可达地址：

```powershell
$env:SWM_PUBLIC_ORIGIN = "http://192.168.1.20:18787" # 替换为分享电脑的 IP
.\share-my-window.exe
```

在 Chrome 的 `chrome://extensions` 或 Edge 的 `edge://extensions` 打开开发者模式，加载解压目录中的 `extension` 文件夹。在扩展中填写服务地址、连接令牌，然后回到已经打开的目标标签页，点击「开始分享」并复制链接给对方。

接收者打开链接，点击画面里的输入位置就能打字。画面占满浏览器内容区；鼠标移至顶部可显示全屏与断开按钮。不要把监听占位地址 `0.0.0.0` 填成访问地址。

首次部署或更换 EXE 路径时，在**管理员 PowerShell** 中执行一次：

```powershell
.\scripts\configure-firewall.ps1
```

该脚本只放行服务端 EXE 的 TCP 18787，默认来源为本地子网，支持 `-WhatIf` 和 `-Remove`。WebRTC 视频使用浏览器自身的随机 UDP 端口；如果分享端使用便携 Chromium / 指纹浏览器且 Windows 网络被标记为 Public，还需要给**实际浏览器 EXE**单独允许来自 `LocalSubnet` 的入站 UDP。典型症状是服务网页和 WebSocket 正常、双方都显示“正在连接”，但视频始终不进入“已连接”。使用代理浏览器时，将服务的局域网 IP 设置为直连。完整命令和排障步骤见 [运行手册](docs/RUNBOOK.md)。

## 管理后台与自动分配

Rust 服务运行在托管电脑上时，访问 `http://服务地址:18787/manage` 并使用管理员令牌登录。管理台按“浏览器与网址 / 分配与链接 / 用户”组织操作，自动读取系统安装目录和注册信息中的浏览器。

1. 在检测结果中选择 Edge 或 Chrome，点击“注册”，给这个浏览器配置命名。
2. 选中已注册的浏览器，添加它可分配的网站名称和网址。
3. 创建用户，在“分配与链接”选择 **用户 + 浏览器 + 网址**，点击“分配并生成链接”。网址下拉框只显示所选浏览器配置的启用网址。
4. 用户直接打开 `/access/<随机密钥>` 即可使用，无需登录管理台或输入密钥。注册和分配都不会启动会话，用户打开链接时才启动所选浏览器。

访问 URL 绑定用户、浏览器配置和网站，地址栏始终保留这个 URL。关闭托管标签页、退出托管浏览器或重启服务后，重新打开同一地址即可重新准备会话。关闭会话保留访问权；点击“收回分配”会立即撤销该用户的旧 URL 并结束会话，重新分配后生成新 URL。

服务自动创建独立目录、安装扩展并完成绑定，不需填写主机密钥或逐次批准。同一程序可注册多个不同名称的配置，分别保存网站登录状态；同一配置下的网址共享该配置的登录状态。新配置需要首次登录目标网站。已存在的配置、网址和访问链接继续保留在对应浏览器下。

如果本机安装了 Ant Browser，管理台会额外显示 “AntBrowser 环境”。点击“读取环境”后可以选择已有配置接入；接入使用 Ant 的 profile ID，启动、代理、指纹、Cookie 和网站存储都由 Ant 保留。分享服务只在该环境的调试端口加载自己的扩展并打开已分配网址。Ant 环境中的多个用户共享该环境的网站登录状态；从管理台移除接入不会删除 Ant 环境。Ant 的本机 Launch API 默认使用 `127.0.0.1:19876`，端口或 API 密钥可在管理台的连接设置中修改。
如果 Ant 环境已经在运行，服务不会为了加载扩展而自动停止或重启它，以免关闭该环境中已有的窗口；这时需要先在 AntBrowser 中为该环境启用共享扩展，再重新打开访问地址。只有环境本身未运行时，服务才会请求 Ant 启动它。

管理台支持删除用户和已注册浏览器。删除用户会清理其授权和访问链接；删除浏览器会同时删除该浏览器下的网址和访问链接，但会保留用户。存在活跃会话时需要先关闭会话；删除 AntBrowser 接入只解除绑定，不删除 Ant 中的 profile。

授权及 URL 保存在 `.local/management.json`（`SWM_DATA_FILE`），浏览器目录保存在 `.local/managed-browsers`（`SWM_BROWSER_DATA_DIR`）；重启和升级时应保留两者。主机和用户密钥可在管理台再次查看。URL 本身就是访问凭证，收回资源授权即可使它失效。`SWM_NO_AUTH=1` 仅用于本机调试，并且服务必须绑定回环地址。

## Linux 静态服务端

提供 **Linux x86_64 / amd64 musl** 的 server-only `tar.gz` 和 SHA256 校验文件；运行机不需要 Rust、Node.js、浏览器或系统 OpenSSL 动态库。服务可与分享电脑分开部署，分享端仍使用 Chromium 扩展。0.4.0 分享端扩展在浏览器本地完成图片粘贴，不依赖 server 操作系统或桌面环境；服务不是 TURN 中继。升级权限和边界见 [分享端图片粘贴](docs/HOST_CLIPBOARD.md)。

下载、环境变量、静态构建及 Actions 补包方法见 [Linux 运行与构建说明](docs/LINUX.md)。本地 Linux/WSL 使用 `node scripts/package-linux.mjs`；CI 在 Windows 检查之外构建、测试并上传 Linux 静态包，Release 工作流支持自动或手动上传。

## 从源码运行

```powershell
git clone https://github.com/smartwang/share-my-window.git
cd share-my-window
cargo build --release --locked
.\target\release\share-my-window.exe
```

分享端加载仓库中的 `extension`。不需要 `npm install` 或前端打包。发布与测试以 Windows 为主要平台；本次验证使用 Rust 1.94、Node 24、Chrome 153。

```powershell
node scripts/verify.mjs                          # Rust / Node / 配置与脚本检查
node scripts/verify.mjs --browser --tab-capture --multi-tab # 单页与双页真实回归
node scripts/extension-smoke.mjs --multi-tab --headed      # 前台 C、后台 A/B 独立共享
node scripts/extension-smoke.mjs --headed       # 有界面 Chrome：含真实 Windows 图片剪贴板
node scripts/extension-smoke.mjs --lan-http      # 非 localhost 的 HTTP 扩展链路
node scripts/package.mjs                        # Windows EXE、扩展和文档 ZIP
```

## 架构与适用范围

原标签页 → MV3 扩展（tabCapture + 页面级输入）→ WebRTC 视频 / DataChannel → 接收网页。Rust 服务负责链接、配对信令、内嵌接收页，不再提供操作系统剪贴板桥接；视频和图片经浏览器 DataChannel/WebRTC 传输，不经服务端转发。

当前源码服务端版本 **0.4.0（待发布）**，扩展版本 **0.4.3**。两者独立编号，具体兼容关系以 `/health` 的服务版本、创建房间返回的协议字段和发布包内的 `BUILD-INFO.json` 为准。多个原标签页可同时独立分享，每页同一时刻一个接收者。先在 A 页开始分享并发出链接 A，再到 B 页开始分享并发出链接 B；C 页不点击开始分享即可保持未分享。停止 A 或刷新接收页 A 不结束 B。新打开的标签页不会自动加入分享；任意 Windows 应用、音频、远端文件上传和原生浏览器菜单尚未支持。

图片由分享端扩展在本地处理（新增 clipboardWrite 权限，无 clipboardRead），仍使用分享电脑的系统剪贴板；同一扩展实例内按完整的“写入→页面粘贴”事务排队，结束或被替换的会话不能继续执行排队粘贴。这不是 OS 剪贴板隔离：其他应用、浏览器配置或扩展实例仍可能覆盖它，原内容不会恢复。独立分享也不会隔离原网站的账号、Cookie 或同源存储。完整测试范围见 [测试报告](docs/TEST_REPORT.md)；不要把普通 Chrome 的结果等同于所有 RoxyBrowser 内核、复杂编辑器或原生 Windows 输入法都已验证。

页面视口同步会改变原网页布局，但实现不调用系统键鼠注入或移动分享者的操作系统窗口。拿到链接的人可操作这个已登录页面；HTTP 不加密网页与信令，因此应在自己信任的网络和接收者之间使用。

## 文档与贡献

[架构](docs/ARCHITECTURE.md) · [协议](docs/PROTOCOL.md) · [变更记录](CHANGELOG.md) · [捕获修复说明](docs/CAPTURE_FIX.md) · [贡献指南](CONTRIBUTING.md)

欢迎通过 [Issues](https://github.com/smartwang/share-my-window/issues) 反馈问题或提交 Pull Request。源码使用 [MIT](LICENSE) 许可证；Windows 包另附依赖的许可证与声明。
