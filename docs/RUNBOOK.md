# 运行手册（0.4）

## 0.4 图片粘贴迁到分享端

先结束旧分享，重新加载 0.4.0 扩展并确认新增的 clipboardWrite 权限，再创建链接。图片通过 DataChannel 到达分享电脑后在浏览器本地粘贴；Linux/Windows server 都不需要桌面剪贴板，不需要本地助手。旧 0.3.0 server 可继续配合新扩展，0.4.0 server 的旧图片 HTTP 端点仅返回 410 升级提示。新源码不等于既有 Release 已更新。

图片会覆盖分享电脑的系统剪贴板，不读取、不持续同步、不恢复原内容。原生 Wayland、特殊浏览器或编辑器需独立验收，详见 [分享端图片粘贴](HOST_CLIPBOARD.md)。

## 本机托管与固定访问 URL

进入 `/manage` 使用管理员令牌登录。在“浏览器与网址”页查看自动检测的浏览器，点击目标程序的“注册”并填写配置名称，随后直接在该浏览器下添加网站名称和网址。新安装不会自动创建浏览器配置。系统从常见安装目录和 Windows App Paths 注册信息检测浏览器，不扫描个人浏览器的账号或历史数据；不兼容的浏览器会标记为暂不支持注册。

在“用户”页创建名称，然后到“分配与链接”依次选择用户、浏览器、该浏览器的网址，点击“分配并生成链接”。复制 `/access/<随机密钥>` 地址给用户即可。后端也验证网址属于所选浏览器，不能通过修改请求跨浏览器分配未配置的网址。网址清单限定可分配的入口地址，不是网页内部跳转的域名防火墙。

如果使用 Ant Browser，可在管理控制台顶部或“接入浏览器 / Ant”弹窗中直接点击“＋ 新建 Ant 实例”创建新的独立指纹环境（支持直连、从 Ant 代理池选择或填写自定义代理，以及分组、标签、内核、指纹与启动参数，默认创建后立即接入控制台），也可以在“AntBrowser 环境”区域点击“读取环境”接入 Ant 中已有的 profile。自定义代理地址仅透传给本机 AntBrowser，不会保存在 Share My Window 中。已接入的 Ant 实例及其名下网址还支持绑定 AntBrowser 中已有的自动化脚本（如登录脚本），在管理台可一键定向在该实例上触发执行并查看最近运行状态；默认沿用 AntBrowser 脚本内置参数（脚本默认参数值不会回传给前端，且不会对普通用户暴露），触发前会自动预注册托管扩展，便于登录完成后直接共享会话。这里绑定的是 Ant 的 profile ID，不会复制或迁移登录 Cookie；Ant 继续负责这个环境的代理、指纹、用户数据目录和启动。Share My Window 会在首次打开用户链接时通过 Ant Launch API 启动或复用该 profile，然后通过 profile 自己的 CDP 端口加载托管扩展。默认 API 地址是 `127.0.0.1:19876`；Ant 开启 API 认证时，在连接设置里填写 API 密钥。多个用户分配同一个 Ant profile 会共享该 profile 的网站登录状态；需要账号隔离时，可直接新建或接入多个 Ant 实例。

首次打开资源时，服务在 `SWM_BROWSER_DATA_DIR/<浏览器ID>/` 下创建 `extension/` 和 `profile/`，从 EXE 中安装配套扩展并写入专用绑定。不要在启动参数中指定 `--user-data-dir`、`--profile-directory` 或覆盖扩展参数；这些由服务管理。扩展目录中的 `managed-config.json` 含主机凭证，不应共享给普通用户。

网站登录与主机绑定是两件事：绑定自动完成，目标网站仍需在新建的专用浏览器中首次登录。账号 Cookie 和网站存储保留在 `profile/`，不会从原来的 Edge、Chrome 或指纹浏览器中自动迁移。多个资源使用同一个浏览器配置时共享其网站登录状态；需要不同账号时创建不同配置。已存在的旧主机与资源不会自动迁移。

用户始终使用同一 URL。关闭标签页后重新打开会创建新标签页；退出整个托管浏览器后重新打开会启动原专用目录；服务重启后保留授权和 URL，旧会话重新建立。重复请求会复用正在准备的会话，超时给出明确错误。关闭会话不收回访问权；在“分配与链接”点击某一项的“收回分配”，会关闭该用户的会话并使该链接失效，其他用户不受影响。

管理台可以直接删除用户或已注册浏览器。用户没有活跃会话时，删除会同步清理其授权和访问链接。浏览器没有活跃会话时，删除会级联删除它下面的网址、授权链接和待处理命令；其他用户记录保留。对于 AntBrowser 环境，“移除接入”只删除 Share My Window 的绑定，Ant profile、Cookie 和登录状态保留；若需在 AntBrowser 中直接删除实例，可在“AntBrowser 环境”列表或已接入 Ant 实例详情页点击“删除 / 删除 Ant 实例”，系统会调用 AntBrowser 删除接口将其移入 Ant 回收站（运行中实例在确认后会先停止再删除），并同步清理控制台关联接入、网址和访问链接。若有活跃会话，接口返回冲突，需要先在“运行状态与历史会话”中关闭会话或确认强制删除。

本机托管使用扩展调试通道截图和 WebRTC，不依赖逐页 `activeTab` 捕获授权。每个托管资源使用独立窗口，视频帧优先直接写入媒体轨道，避免后台标签页和不可见画布暂停采集。手动“分享当前标签页”仍使用 `tabCapture`，按原有流程操作。升级 EXE 后，需要退出并重新打开受服务管理的专用浏览器，才能加载新的内嵌扩展；无需重新接入或重新分配资源。

本机自动启动使用注册时选定的程序。Edge 和 Chrome 均通过本机回环地址的随机调试端口检查并安装专用扩展。启动时建立带专用标记的页面，由扩展直接导航到分配的网址；恢复时遗留的标记页会在托管页面就绪后清理，不会清理普通空白页或其他标签页。已启用的扩展会直接复用，避免重复安装丢失标签页管理记录。初始化失败会显示到会话错误中。浏览器策略可能限制扩展安装。服务运行账号必须能启动浏览器并读写其专用目录；作为 Windows 服务在非交互会话运行未纳入本机有界面模式的验证范围。

Ant profile 已在 Ant 中运行时，如果尚未加载 Share My Window 扩展，服务不会自动停止或重启该 profile，避免关闭其中已有的窗口；请先在 AntBrowser 中为该 profile 启用 Share My Window 扩展，再重新打开用户链接。只有 profile 未运行时，服务才会通过 Ant Launch API 启动它；之后同一 profile 可由用户链接自动复用，重复访问不会重复创建环境。

如果旧专用配置中的托管扩展已被禁用，服务会通过浏览器设置接口开启该配置的开发者模式，并启用专用目录中的托管扩展；不修改个人浏览器配置，不直接编辑带签名的浏览器首选项。浏览器管理策略拒绝启用时会报错。关闭最后一个窗口后仍存活的后台进程不能单独代表浏览器可用，服务会结合扩展心跳重新唤起。

## 0.3 多标签页独立分享

从 GitHub Releases 下载 0.3.0 Windows ZIP，加载包内的 `extension` 目录；源码用户加载当前仓库的 `extension`。已加载旧发布包中的扩展不会随源码更新。先结束旧分享，再在扩展管理页重新加载更新后的扩展，确认版本为 0.3.0。重新加载会清理旧会话，需要重新生成链接。

在 A 标签页打开扩展，点击「开始分享」，将链接 A 发给甲；切到 B 标签页重复此操作，将链接 B 发给乙。C 标签页不点击开始分享，继续本地使用。在任何标签页打开弹窗，都可通过「正在分享」列表逐页复制链接或结束；顶部操作仅对应当前标签页。停止 A、关闭 A 或刷新接收页 A 不会结束 B。

每个标签页同一时刻一个接收者，同链接的新连接只替换该页旧接收者。新打开的标签页不会自动分享。同一浏览器配置的账号、Cookie、同源存储及系统剪贴板仍共享，不是安全沙箱。图片写入和粘贴在同一扩展内排队，但不阻止其他程序或浏览器实例改写系统剪贴板。

测试使用临时 Chrome 配置和随机服务端口，不会替换正在运行的日常服务。多会话的服务协议未变；升级扩展后应使用兼容 inputProtocol=2 / sessionProtocol=1 的服务，旧 0.1 服务不兼容。

## 更新已有安装

从 GitHub Releases 下载新的 Windows ZIP，关闭旧服务控制台，再运行新目录中的 `share-my-window.exe`。源码构建使用 `target\release\share-my-window.exe`。确认控制台与扩展管理页显示同一个版本，重新加载扩展并创建新分享链接。

仅替换磁盘文件不会更新仍在运行的进程。服务随机生成连接令牌时，重启后使用新控制台显示的值。更换 EXE 完整路径后，需要在新目录运行防火墙配置脚本；同路径更新可沿用原规则。

Windows 会锁住正在运行的 EXE。开发时可以先关闭旧进程，或在独立输出目录构建，待方便时再替换：

```powershell
$env:CARGO_TARGET_DIR = "target\staging"
cargo build --release --locked
# 关闭旧服务后，再将 target\staging\release\share-my-window.exe 复制到实际部署目录。
```

0.1 接收页与 0.2 输入协议不兼容，不要混用；0.2.1 修复实际扩展采集宽高颠倒，0.2.2 增加分享期间重连/替换、视频策略与图片剪贴板，0.2.3 修复同一接收标签页在不同邀请之间切换并补充浏览器 WebRTC 防火墙排障。当前运行版本可通过 `/health` 查询。

## 默认局域网启动

```powershell
cd C:\src\share-my-window
$env:SWM_PUBLIC_ORIGIN = "http://192.168.1.20:18787" # 替换为本机实际 LAN IP
.\target\release\share-my-window.exe
```

默认监听 `0.0.0.0:18787`，HTTP，不要求证书。源码目录使用上述 EXE；发布包根目录使用 `.\share-my-window.exe`。Windows 未设置公开地址时会从已连接的以太网或 Wi-Fi 网卡中选择地址，并排除 TUN、VPN、代理隧道、容器和虚拟主机网卡；多个真实网卡同时在线时，仍建议明确指定 `SWM_PUBLIC_ORIGIN`。

扩展、邀请和接收页均使用同一个公开地址，而不是监听占位地址 0.0.0.0。`127.0.0.1` 仅用于本机测试。可先访问终端地址的 `/health` 查看版本，或 `/test-page` 打开项目自带输入验证页。

旧终端若残留 TLS 配置，改用 HTTP 时只清理当前进程变量：

```powershell
Remove-Item Env:SWM_TLS_CERT, Env:SWM_TLS_KEY -ErrorAction SilentlyContinue
$env:SWM_PUBLIC_ORIGIN = "http://192.168.1.20:18787"
.\target\release\share-my-window.exe
```

## 分享和操作

在浏览器扩展管理页加载 `extension` 文件夹，填写服务地址和控制台连接令牌。在要分享的原标签页点击「开始分享」→「复制链接」。接收者打开链接便自动连接和操作，无名字、申请、批准或接管开关。

接收者点击画面里的输入框直接输入。中文使用接收电脑的输入法，组词在原页面中预览，确认后只提交一次。普通英文、Enter、多行、方向、Tab、删除、Ctrl+A、撤销/重做直接作用于原页面。纯文本粘贴直接输入；PNG/JPEG/WebP 图片通过独立 DataChannel 到分享端扩展，在浏览器本地规范化为 PNG 后原生复制并粘贴到对应 tab（不再请求 server 写系统剪贴板），当前不会恢复原剪贴板内容。复制/剪切仍使用原页面的文本选区。

画面自动占满浏览器内容区；窗口尺寸与 DPI 变化会同步原页面布局及捕获分辨率。顶部工具条会自动隐藏，鼠标移至顶部显示；全屏按钮或 F11 可进入浏览器级全屏。切走后按键自动释放，回来点一下画面继续输入，不会锁成只看模式。

关闭扩展 popup 不结束共享。接收端关闭、刷新或网络短暂断开后，分享会话仍保持，原链接可以再次接入；每个共享标签页同一时刻只允许一个接收端，新接收端只替换该标签页的旧连接。只有分享者结束共享、原标签页/调试器结束、服务进程退出或可选 TTL 到期才会使链接失效。默认不会因为 15 分钟计时强制结束。原标签页不关闭，结束时恢复页面视口，不重置登录态。

## Windows 防火墙与代理

原有项目 `target\release\share-my-window.exe` 的 TCP 18787 放行规则继续使用，不需要每次更新重建。同一路径替换新版 EXE 后规则仍绑定该路径。

首次部署/更换 EXE 目录时，在管理员 PowerShell 从项目或发布包根目录执行：

```powershell
.\scripts\configure-firewall.ps1 -WhatIf # 预览
.\scripts\configure-firewall.ps1         # 指定 EXE / TCP 18787 / LocalSubnet
```

支持 `-Port 23456`、`-ProgramPath "C:\Apps\ShareMyWindow\share-my-window.exe"`、`-RemoteAddress "192.168.1.0/24"` 和 `-Remove`。重复执行更新同一条规则，不修改网络类别或全局防火墙开关。发布包与源码 EXE 位置不同，需要按实际使用位置配置。

RoxyBrowser 开启代理时，需要让配对服务的 IP/端口直连；业务网站可以继续走原代理。还要检查它的端口扫描保护是否放行 18787。先从出问题的同一个浏览器窗口访问 `/health`；如果网页可以打开而扩展仍无法创建链接，再检查扩展请求错误。

TCP 18787 是配对/网页服务端口；WebRTC 视频仍由浏览器对等传输，不会全部改走该 TCP 端口。浏览器会为 ICE/WebRTC 使用动态 UDP 端口，因此“能打开分享链接 / WebSocket 已配对”并不能证明视频 UDP 已被 Windows 防火墙放行。

如果分享端使用便携 Chromium、指纹浏览器或其他独立 Chrome 内核，Windows 防火墙规则按**实际 EXE 路径**匹配。普通 Chrome 已被系统放行，不代表另一个 `chrome.exe` 也被放行。尤其当 `Get-NetConnectionProfile` 显示 `NetworkCategory = Public`，而双方都停在“对方正在连接…” / “正在连接共享页面…”时，应优先检查分享浏览器的入站 UDP。

先确认实际浏览器路径与网络类别：

```powershell
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Select-Object ProcessId, ExecutablePath, CommandLine

Get-NetConnectionProfile |
  Select-Object Name, InterfaceAlias, NetworkCategory, IPv4Connectivity
```

然后在**管理员 PowerShell**中只给实际分享浏览器 EXE 放行本地子网入站 UDP。下面的路径只是示例，必须替换为正在运行的浏览器路径：

```powershell
$browser = "C:\Apps\PortableChromium\chrome.exe"
New-NetFirewallRule `
  -DisplayName "Share My Window - Browser WebRTC UDP - LAN" `
  -Direction Inbound `
  -Action Allow `
  -Program $browser `
  -Protocol UDP `
  -RemoteAddress LocalSubnet `
  -Profile Public
```

如果实际网卡是 Private/Domain，可把 `-Profile Public` 改成对应类别或按部署要求使用 `Any`。WebRTC 的本地 UDP 端口是动态的，不要误以为只需开放 TCP/UDP 18787。撤销测试规则：

```powershell
Remove-NetFirewallRule -DisplayName "Share My Window - Browser WebRTC UDP - LAN"
```

本项目的 `scripts/configure-firewall.ps1` **只管理 share-my-window.exe 的 TCP 信令规则**，故意不会替其他浏览器程序开 UDP。跨 VLAN、网络隔离或浏览器策略仍可能影响直连；当前不提供 TURN 自动回退。实际排障中也验证过：某些 Chromium 的“禁用非代理 UDP”会让普通网页 ICE 探针不暴露 candidate，但扩展 offscreen WebRTC 仍可产生并使用局域网 host UDP candidate，因此不要只根据该开关判断 Share My Window 是否可用，应以扩展真实连接和防火墙规则为准。

## 配置

| 环境变量 | 默认 / 作用 |
| --- | --- |
| SWM_BIND | `0.0.0.0:18787`；可以自定义地址及端口 |
| SWM_PUBLIC_ORIGIN | 实际 HTTP(S) IP/域名；不设置时自动推导；多网卡推荐显式指定 |
| SWM_ADMIN_TOKEN | 创建分享用连接令牌；未设置时启动时随机生成并在本机控制台显示 |
| SWM_TLS_CERT / SWM_TLS_KEY | 可选，成对提供有效 PEM 文件才启用 HTTPS |
| SWM_SESSION_SECONDS | 默认 0，持续到手动结束/断线；可设 60—604800 秒 |
| SWM_EXTENSION_ID | 可选部署限制；普通 LAN 使用不需要设置 |
| SWM_DATA_FILE | 默认 `.local/management.json`；管理后台的主机、用户、资源和会话状态文件 |
| SWM_BROWSER_DATA_DIR | 默认 `.local/managed-browsers`；本机托管的持久浏览器配置和配套扩展目录 |
| SWM_NO_AUTH | 设为 `1` 开启本机管理调试模式；服务必须绑定回环地址，不用于生产 |

服务地址记在扩展 local storage，连接令牌只记在当前浏览器 session storage。需要 HTTPS 时配置成对 PEM，并设置匹配的 https 公开地址；HTTP 仍然是默认。

```powershell
$env:SWM_PUBLIC_ORIGIN = "https://share.example.lan:18787"
$env:SWM_TLS_CERT = "C:\certs\fullchain.pem"
$env:SWM_TLS_KEY = "C:\certs\private-key.pem"
.\target\release\share-my-window.exe
```

## 排障

看到旧批准按钮或文字面板：当前浏览器仍使用 0.1 页面/扩展，先检查 `/health` 的 version，再重载扩展并新建链接。

HTTP 401 通常是重启后扩展仍使用旧连接令牌；403 通常是服务地址与公开地址不一致。`localhost`、`127.0.0.1` 和真实 LAN IP 不混用。

分辨率颠倒或内部黑边：先确认扩展版本至少为 0.2.1，发布包应显示当前 0.3.0（仅刷新接收网页不会更新捕获代码）。新版在尺寸变化时重建采集轨道而不是拉伸旧画面；鼠标悬停尺寸数字可看页面、采集、解码三层尺寸。Roxy 特定内核仍需实测。Chrome 调试提示条会占据源标签页顶部空间；停止后返回源页面恢复原生布局，不由软件强制激活窗口。

输入法候选窗/特殊编辑器异常：先用 `/test-page` 验证普通输入、多行和富文本，并记录浏览器内核版本、输入法与缩放。跨进程 iframe、复杂网站编辑器和 Windows 候选窗位置不等同于普通输入框。

新标签页不自动加入共享；文件上传暂未实现，会提示但不会结束整个会话。原生浏览器菜单/设置不是被共享网页的一部分。调试器被浏览器释放、用户关闭原标签页时则确实需要结束共享。

## 自动化检查 / 打包

```powershell
node scripts/verify.mjs
node scripts/verify.mjs --browser --lan-http --tab-capture --multi-tab
node scripts/extension-smoke.mjs --lan-http
node scripts/local-access-smoke.mjs # 独立临时数据：自动绑定、固定 URL、关闭标签/浏览器、服务重启
node scripts/local-access-smoke.mjs --headed-host # 按实际有界面托管模式验证；仅操作临时浏览器
node scripts/package.mjs
```

本机固定 URL 测试也可设置 `SWM_TEST_HOST` 为本机局域网 IP，以随机端口验证非 localhost 的 HTTP 链路。2026-10-22 已在 Windows Edge 155 的有界面和无界面模式验证自动绑定、持续画面、关闭标签页/浏览器、服务重启、同浏览器双资源和撤销 URL；其他浏览器发行版需单独验证。

无 npm 依赖。浏览器 smoke 使用隔离 Chrome 的真实标签页 `getDisplayMedia` 捕获，通过真实 WebRTC/DataChannel 和生产 PageController 验证直接输入与尺寸同步；不是旧版 canvas 流模拟，也不是完整扩展/Roxy 端到端验收。中文由浏览器原生 composition 事件测试，未操作日常账号或 Windows 输入法 UI。

记录在 `.local/verify-ux-v2-final.log`、`.local/ux-v2-loopback.json`、`.local/ux-v2-lan-http.json` 和 `.local/receiver-ux-v2.png`。测试结束关闭自己的进程和临时配置，不中断正在运行的用户服务。

Release 网络回归可设置 `SWM_TEST_BINARY` 与 `SWM_TEST_SERVER` 为 `target/release/share-my-window.exe` 后运行 `node --test tests/network.test.mjs tests/server.test.mjs`。默认随机端口，不与现有 18787 服务冲突。TLS 测试临时生成证书，不安装到系统。

发布包包含 EXE、扩展、文档、防火墙脚本和 SHA256 清单；同名产物不覆盖。服务仍运行旧进程时，更新完成后需要自行重启才会读取新程序与内嵌页面。

真实扩展回归结果见 `.local/capture-headless.json`、`.local/capture-headless-lan.json`；旧版本失败证据见 `.local/capture-baseline.json`。测试通过四角像素检查避免仅分辨率数字正确而实际内容被裁切。

构建旧 EXE 被占用时可设置 `$env:CARGO_TARGET_DIR = "target/capture-fix"`，打包脚本会从同一构建目录取 EXE，不会误打包仍在运行的旧二进制。
