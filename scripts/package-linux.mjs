// Build a server-only Linux x86_64 musl archive, including immutable source identity.
import { spawnSync } from 'node:child_process';
import { cpSync, chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { inspectStaticElf } from './static-elf.mjs';
import { writeThirdPartyNotices } from './third-party-notices.mjs';
import { readProjectVersions } from './project-version.mjs';
const toolingRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { source: { type: 'string', default: toolingRoot } } });
const source = resolve(values.source), target = 'x86_64-unknown-linux-musl';
if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Run this script on Linux x86_64 (native Linux or WSL).');
process.chdir(source);
const env = { ...process.env,
  CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: process.env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER || 'musl-gcc',
  CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS: '-C target-feature=+crt-static',
  CC_x86_64_unknown_linux_musl: process.env.CC_x86_64_unknown_linux_musl || 'musl-gcc' };
function run(command, args, capture = false) {
  const r = spawnSync(command, args, { env, stdio: capture ? 'pipe' : 'inherit', encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(r.error?.message || r.stderr || `${command} failed (${r.status})`);
  return r.stdout?.trim();
}
const versions = readProjectVersions(source);
const version = versions.serverVersion;
const extensionVersion = versions.extensionVersion;
const metadata = JSON.parse(run('cargo', ['metadata', '--locked', '--no-deps', '--format-version', '1'], true));
if (!metadata.packages.some(p => p.name === 'share-my-window' && p.version === version)) throw new Error('Cargo/package version mismatch');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Unsafe package version');
const commit = run('git', ['rev-parse', 'HEAD'], true);
const dirty = Boolean(run('git', ['status', '--porcelain'], true));
const name = `share-my-window-${version}-linux-x86_64-musl-${commit.slice(0, 7)}${dirty ? '-working' : ''}`;
const output = resolve('dist', name), archive = output + '.tar.gz';
if (existsSync(output) || existsSync(archive)) throw new Error(`Output already exists; refusing to overwrite: ${output}`);
run('cargo', ['build', '--release', '--locked', '--target', target]);
const binary = resolve(process.env.CARGO_TARGET_DIR || 'target', target, 'release', 'share-my-window');
const linkage = inspectStaticElf(readFileSync(binary));
mkdirSync(output, { recursive: true });
cpSync(binary, join(output, 'share-my-window')); chmodSync(join(output, 'share-my-window'), 0o755);
cpSync('LICENSE', join(output, 'LICENSE'));
cpSync(join(toolingRoot, 'docs/LINUX.md'), join(output, 'README.md'));
cpSync(join(toolingRoot, 'docs/HOST_CLIPBOARD.md'), join(output, 'HOST_CLIPBOARD.md'));
cpSync(join(toolingRoot, 'docs/licenses/musl-COPYRIGHT.txt'), join(output, 'MUSL-COPYRIGHT.txt'));
const count = writeThirdPartyNotices(join(output, 'THIRD_PARTY_NOTICES.md'), target);
const build = { version, serverVersion: version, extensionVersion, commit, dirty, target, ...linkage,
  rustc: run('rustc', ['--version'], true), builtAt: new Date().toISOString(),
  toolingCommit: run('git', ['-C', toolingRoot, 'rev-parse', 'HEAD'], true),
  toolingDirty: Boolean(run('git', ['-C', toolingRoot, 'status', '--porcelain'], true)) };
writeFileSync(join(output, 'BUILD-INFO.json'), JSON.stringify(build, null, 2) + '\n');
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
writeFileSync(join(output, 'SHA256SUMS.txt'), readdirSync(output).sort()
  .map(file => `${digest(join(output, file))}  ${file}`).join('\n') + '\n');
run('tar', ['-czf', archive, '-C', dirname(output), name]);
writeFileSync(archive + '.sha256', `${digest(archive)}  ${basename(archive)}\n`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
  `directory=${dirname(output)}\narchive=${archive}\nbinary=${join(output, 'share-my-window')}\ncommit=${commit}\nversion=${version}\nextensionVersion=${extensionVersion}\n`);
console.log(`Static ELF verified: ${JSON.stringify(linkage)}\nIncluded licenses for ${count} crates.`);
console.log(`Archive: ${archive}\nSHA256: ${digest(archive)}`);
