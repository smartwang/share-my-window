// Build a Windows bundle. Generated outputs live only under ignored dist/.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join, relative } from 'node:path';
import { writeThirdPartyNotices } from './third-party-notices.mjs';
import { readProjectVersions } from './project-version.mjs';
process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
if (process.platform !== 'win32') throw new Error('This packaging script targets Windows. Build cargo release directly on other platforms.');
function run(command, args, capture = false) {
  const result = spawnSync(command, args, { stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(result.error?.message || result.stderr || `${command} failed`);
  return result.stdout?.trim();
}
const buildRoot = resolve(process.env.CARGO_TARGET_DIR || 'target');
run('cargo', ['build', '--release', '--locked']);
const versions = readProjectVersions(process.cwd());
const version = versions.serverVersion;
const extensionVersion = versions.extensionVersion;
const metadata = JSON.parse(run('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], true));
if (!metadata.packages.some(packageInfo => packageInfo.name === 'share-my-window' && packageInfo.version === version)) {
  throw new Error('Cargo metadata does not match the project version');
}
const commit = run('git', ['rev-parse', '--short', 'HEAD'], true);
const dirty = Boolean(run('git', ['status', '--porcelain'], true));
const name = `share-my-window-${version}-windows-${process.arch}-${commit}${dirty ? '-working' : ''}`;
const output = resolve('dist', name);
const archive = output + '.zip';
if (existsSync(output) || existsSync(archive)) throw new Error(`Output already exists; preserve or explicitly remove it before repackaging: ${output}`);
mkdirSync(output, { recursive: true });
cpSync(join(buildRoot, 'release', 'share-my-window.exe'), join(output, 'share-my-window.exe'));
cpSync('assets/share-my-window.ico', join(output, 'share-my-window.ico'));
cpSync('extension', join(output, 'extension'), { recursive: true });
cpSync('docs', join(output, 'docs'), { recursive: true });
for (const file of ['README.md', 'README.en.md', 'LICENSE', 'CONTRIBUTING.md', 'CHANGELOG.md']) cpSync(file, join(output, file));
const noticeCount = writeThirdPartyNotices(join(output, 'THIRD_PARTY_NOTICES.md'));
console.log(`Included license texts for ${noticeCount} locked native-target crates.`);
mkdirSync(join(output, 'scripts'));
cpSync('scripts/configure-firewall.ps1', join(output, 'scripts/configure-firewall.ps1'));
writeFileSync(join(output, 'START-HERE.txt'), [
  `Share My Window ${version} - open a link, control the original tab, type directly.`,
  'Source and updates: https://github.com/smartwang/share-my-window',
  'Project license: MIT (LICENSE). Dependency licenses: THIRD_PARTY_NOTICES.md.',
  'Run share-my-window.exe directly. LAN HTTP is the default; certificates are optional.',
  'Default listener: 0.0.0.0:18787 (all IPv4 interfaces). Access it using the actual LAN IP/name, not 0.0.0.0.',
  'The public address is inferred from the system route. On multi-adapter/VPN machines, set SWM_PUBLIC_ORIGIN=http://your-LAN-IP:18787 if needed.',
  'Set the service address and connection token in the extension, click Start sharing, then copy the link.',
  'Share A and B separately: each tab has its own link and receiver. Unshared C stays local. Use the popup list to stop one tab without stopping the others.',
  'Upgrading to 0.4: reload the included sharing extension, allow clipboardWrite, and create new links. Image paste runs locally in the host browser; the server no longer writes a clipboard. See docs/HOST_CLIPBOARD.md.',
  'The viewer opens the link and controls immediately. Click the displayed page to type, including IME. No approval or control switches.',
  'Video fills the receiver window; page layout, capture size and DPR follow automatically. Use the top toolbar or F11 for browser fullscreen.',
  'Upgrading from 0.1: restart the server, reload the included extension and create a new link. Both sides must be updated.',
  'Read README.md and docs/RUNBOOK.md. Review docs/TEST_REPORT.md for unverified Windows/extension behavior.',
  'Administrator firewall setup: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/configure-firewall.ps1',
  'The firewall helper scopes TCP 18787 to this EXE and LocalSubnet; -WhatIf previews and -Remove revokes it.',
  'WebRTC media uses browser-owned dynamic UDP ports. Portable/fingerprint Chromium on a Windows Public network may also need a separate inbound UDP LocalSubnet rule for the actual browser EXE; see docs/RUNBOOK.md.',
  'Closing the server console ends its sessions. The server itself does not install firewall rules, services or certificates.',
].join('\r\n') + '\r\n');
writeFileSync(join(output, 'BUILD-INFO.json'), JSON.stringify({ version, serverVersion: version, extensionVersion, commit, dirty, platform: process.platform, arch: process.arch, builtAt: new Date().toISOString() }, null, 2));
function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
}
const hashes = files(output).sort().map(path => `${createHash('sha256').update(readFileSync(path)).digest('hex')}  ${relative(output, path).replaceAll('\\', '/')}`).join('\n');
writeFileSync(join(output, 'SHA256SUMS.txt'), hashes + '\n');
const quote = value => "'" + value.replaceAll("'", "''") + "'";
run('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -LiteralPath ${quote(output)} -DestinationPath ${quote(archive)} -CompressionLevel Optimal`]);
console.log(`Bundle: ${output}\nArchive: ${archive}`);
console.log('No credentials, node_modules, user browser profiles or private keys are included.');
