# Changelog

## 0.4.0 — Unreleased

- Move image paste to the sharing browser: native PNG copy/Paste via the extension, independent of the signaling server OS/location. No native helper is required.
- Add clipboardWrite permission (not clipboardRead); normalize PNG/JPEG/WebP, preserve self-contained rich-text image HTML, and clean temporary resources.
- Remove server-side Windows DIB/OS clipboard code; the retired endpoint returns HTTP 410 with an upgrade hint. New extensions retain compatibility with 0.3.0 signaling.
- Serialize host image transactions and per-tab input; reject stale receiver/navigation jobs and bound image transfer memory, size and time.
- Add trusted image/pixel/rich-text regression for background A/B with foreground C and no image HTTP uploads; run Linux browser clipboard checks in Actions.
- Bound managed assignment and command history, avoid persisting host heartbeats on every poll, and expire stuck release operations.
- Restrict no-auth debugging to loopback, expire local management codes, bound management request bodies, and allow PATCH in the CORS contract.
- Add a timeout for the first managed screencast frame and clean up deleted managed browser processes and runtime state.
- Acknowledge managed capture geometry immediately, detect transposed video frames at the receiver, and retry same-size tab capture a limited number of times.
- Optimize managed screencast (bounded JPEG + latest-frame pipelining), coalesce wheel bursts, decouple throttled surface inspection, and tune WebRTC encoding policy and static-page canvas keepalive.
- Redesign the management console with sidebar navigation, live session monitoring, searchable AntBrowser/local discovery, batch grants, grouped link views, user rename, and force/bulk cleanup across browsers, websites, users, and grants.
- Record independent server and extension versions in build metadata and verify them during source checks and packaging.


- Add Linux x86_64 musl server-only packaging with SHA256, embedded assets, source/build identity and dependency notices.
- Add reusable Linux static CI, Rust/Node/HTTP/WS/TLS regressions, ELF checks and an unprivileged empty-chroot smoke test; support manual builds and appending Linux assets to exact existing release tags without moving them or overwriting Windows assets.
- Document remote Linux deployment and the unsupported Windows image clipboard bridge on Linux.

## 0.3.0 — 2026-09-30

- Share multiple existing tabs simultaneously, with independent rooms, links, capture streams, input queues, viewport sizing, diagnostics and per-tab badges.
- Scope the popup to the selected tab; list all active shares with separate copy-link and stop controls. An unshared tab remains unshared.
- Reuse one offscreen document for multiple media sessions. Stopping or closing one source does not close the others; the last share releases the document.
- Recover all saved tabs after worker restart, reject stale session actions and receiver input, and serialize startup/cleanup to protect concurrently starting tabs.
- Serialize the complete image-clipboard write-and-paste transaction within an extension instance, canceling stale queued work. The OS clipboard remains shared with external applications and other browser instances.
- Add worker, media and popup regressions plus a real dual-tab capture scenario, including background input, decoded-pixel identity, independent resizing/reconnect and selective teardown.

## 0.2.3 — 2026-09-29

- Fix same-tab navigation between different sharing invitations on the same server: a new room/token fragment now replaces the current viewer connection instead of being ignored as a hash-only navigation.
- Document the separate Windows firewall requirement for WebRTC media when a portable or fingerprint Chromium executable is used on a Public network: allow inbound UDP from LocalSubnet for the actual browser executable, in addition to the server's TCP 18787 rule.

## 0.2.2 — 2026-09-29

- Keep a sharing link reusable for the lifetime of the share while allowing only one active receiver; a newer receiver replaces the previous connection.
- Preserve the invite in receiver session storage so browser refresh reconnects without putting the token back in the address bar.
- Add selectable WebRTC degradation behavior: balanced, frame-rate-first, or resolution-first.
- Add host-side WebRTC diagnostics for FPS, bitrate, RTT, codec, and quality limitation reason.
- Add PNG/JPEG/WebP clipboard image paste over a separate binary DataChannel, capped at 16 MiB, with a host-token-authenticated native Windows DIB clipboard bridge.
- Support clipboard image transfer on LAN HTTP receivers where `crypto.randomUUID()` is unavailable.
- Debounce receiver resize updates to reduce repeated exact-size tab recapture while resizing.

## 0.2.1 — 2026-09-24

- Fix width/height transposition in the actual `chrome.tabCapture` pipeline.
- Reopen the original tab stream with explicit capture dimensions and replace the sender track without reloading the page or reconnecting the session.
- Add a real MV3 extension regression covering landscape, portrait, HiDPI, decoded dimensions, all four corner pixels, pointer mapping, and page-state preservation.
- Show page, capture, and decoded dimensions in the existing toolbar tooltip.
- Publish source under MIT, add bilingual entry documentation, contribution guidance, CI, and licensed Windows distribution packaging.

## 0.2.0 — 2026-09-24

- Open sharing links and control immediately, without request forms or approval switches.
- Type directly in the shared interface, including IME composition and plain-text clipboard events.
- Use the entire receiver content area and synchronize page viewport and DPR.
- Continue ordinary in-tab navigation and remove the default fifteen-minute disconnect.

## 0.1.0 — 2026-09-24

- Initial Rust signaling server, Chromium extension, and WebRTC receiver prototype.
- LAN listener on TCP 18787, optional TLS, and a Windows firewall helper.
