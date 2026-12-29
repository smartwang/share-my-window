# Share My Window

**Share an already-open, signed-in browser tab with another computer.**

[简体中文](README.md) · [Windows downloads](https://github.com/smartwang/share-my-window/releases/latest) · [MIT license](LICENSE)

Click **Start sharing**, send the link, and the recipient can interact immediately. The website keeps running in your original tab; this is neither whole-desktop remote control nor a new login on the recipient's computer.

## Features

- Open-link control: no viewer application, approval dialogs, or control toggles.
- In-place typing: normal text, IME composition, editing shortcuts, plain text, and PNG/JPEG/WebP image paste without a separate submission panel.
- Independent tab sharing: A and B have separate links, video, input, viewport and stop controls. Unshared C stays local. The popup manages the selected tab and lists all running shares.
- Reusable link while sharing: refresh or reopen the same link to reconnect. Each shared tab has one active receiver; a newer connection replaces only that tab's previous receiver.
- Receiver-sized rendering: page layout and captured pixels follow window size and device pixel ratio, with selectable balanced, frame-rate-first, or resolution-first video behavior.
- Existing page state: no deliberate reload or profile copying; ordinary in-tab navigation continues sharing.
- LAN-first deployment: one Rust server executable, a Chromium extension for the host, and an ordinary browser for the receiver. HTTP by default; TLS is optional.

![Real extension capture of the included test page](docs/assets/capture-demo.png)

*The four corner markers are part of the capture regression fixture. No real account is shown.*

## Quick start — Windows

Download the Windows ZIP from [Releases](https://github.com/smartwang/share-my-window/releases/latest), extract it, and run:

```powershell
.\share-my-window.exe
```

The default listener is **0.0.0.0:18787**. The console prints the service URL and connection token. On a multi-adapter or VPN machine, choose the LAN address your recipient can reach:

```powershell
$env:SWM_PUBLIC_ORIGIN = "http://192.168.1.20:18787" # Replace with the host's LAN IP
.\share-my-window.exe
```

Open `chrome://extensions` (or `edge://extensions`), enable developer mode, and load the extracted `extension` directory. Set the service URL and console token in the extension. Return to your existing website tab, click **Start sharing**, copy the link, and send it to the recipient.

The recipient opens the link and clicks directly inside the displayed page to type. The video occupies the browser content area; the auto-hiding top toolbar provides fullscreen and disconnect. Do not use `0.0.0.0` as a browsing address.

On initial deployment or after moving the executable, run once from an **administrator PowerShell**:

```powershell
.\scripts\configure-firewall.ps1
```

This helper only allows TCP 18787 for the server executable from the local subnet. WebRTC media uses random UDP ports owned by the browser process. If the host uses a portable/fingerprint Chromium build and Windows classifies the network as Public, separately allow inbound UDP from `LocalSubnet` for the **actual browser executable**. A common symptom is that HTTP/WebSocket signaling works and both sides remain at “connecting”, but WebRTC never becomes connected. Proxy browsers should connect directly to the service's LAN IP. Commands and troubleshooting are in the Chinese [runbook](docs/RUNBOOK.md).

## Linux static server

A **Linux x86_64 / amd64 musl** server-only tar.gz and SHA256 are supported. Receiver assets are embedded; the runtime machine needs no Rust, Node.js, browser, glibc or OpenSSL shared library. The sharing computer still uses the Chromium extension. Extension 0.4.0 performs image paste in the sharing browser, independent of the server OS. No server-side desktop or clipboard helper is required. The server is not a TURN relay; see [host clipboard](docs/HOST_CLIPBOARD.md) for permissions and limits.

See [Linux deployment and build instructions](docs/LINUX.md). Build with `node scripts/package-linux.mjs` on Linux/WSL. CI retains Windows checks and adds Linux static builds, live server regressions, ELF validation and an unprivileged empty-chroot smoke test. A separate release workflow can append assets to an existing tag without changing it.

## Build and test

```powershell
git clone https://github.com/smartwang/share-my-window.git
cd share-my-window
cargo build --release --locked
.\target\release\share-my-window.exe
```

Load `extension` from the repository. No npm install or frontend bundler is required. Windows remains the desktop validation target; Linux x86_64 musl is also supported for the standalone server. Browser validation used Rust 1.94, Node 24, and Chrome 153.

```powershell
node scripts/verify.mjs
node scripts/verify.mjs --browser --tab-capture --multi-tab
node scripts/extension-smoke.mjs --multi-tab --headed
node scripts/extension-smoke.mjs --headed       # Includes the real Windows image clipboard path
node scripts/extension-smoke.mjs --lan-http
node scripts/package.mjs
```

## Architecture and current limits

Original tab → MV3 extension (`tabCapture` and page-scoped input) → WebRTC video / DataChannel → receiver webpage. The Rust process provides signaling, the embedded receiver assets, but never writes an OS clipboard. Video and clipboard images travel browser-to-browser, not through server HTTP endpoints.

**Server source version: 0.4.0 (unreleased).** The sharing extension is version 0.4.3. These versions are tracked independently. Use the `/health` server version, the protocol fields returned when creating a room, and `BUILD-INFO.json` in a release bundle to verify compatibility. Multiple existing tabs can be shared simultaneously, each with an independent link and one active receiver. Start sharing on A, then on B; leave C unshared. Stopping A or refreshing receiver A does not end B. Newly opened tabs are not shared automatically. Arbitrary Windows applications, audio, remote file upload, and native browser menus are not supported.

Host-browser image paste requires clipboardWrite (not clipboardRead). Image clipboard write-and-paste transactions are serialized across sessions in one extension instance; queued work is rejected when its session ends or receiver generation changes. The OS clipboard is still shared with other applications and browser profiles/extension instances, and its previous contents are not restored. Independent sharing does not isolate website accounts, cookies or same-origin storage. Browser-specific behavior, complex editors, native Windows IME UI, and multi-machine deployments require their own validation; see the [test report](docs/TEST_REPORT.md).

Viewport synchronization changes the original page's layout without moving the host OS window or injecting global mouse/keyboard events. Anyone with the sharing link can operate that signed-in page. HTTP does not encrypt the webpage or signaling; use a trusted network and recipient, or configure optional TLS.

## Contributing and license

[Issues](https://github.com/smartwang/share-my-window/issues) and pull requests are welcome. See [CONTRIBUTING](CONTRIBUTING.md), [CHANGELOG](CHANGELOG.md), and the [architecture](docs/ARCHITECTURE.md).

Licensed under [MIT](LICENSE). Windows bundles also include notices and license texts for their Rust dependencies.
