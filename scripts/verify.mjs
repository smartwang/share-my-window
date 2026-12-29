// Reproducible fail-fast checks; no npm dependencies are required.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readProjectVersions } from './project-version.mjs';
process.chdir(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const versions = readProjectVersions(process.cwd());
console.log(`Versions: server ${versions.serverVersion}, extension ${versions.extensionVersion}`);
function run(command, args) {
  console.log(`\n> ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) {
    console.error(result.error?.message || `Check failed with exit code ${result.status}`);
    process.exit(result.status || 1);
  }
}
run('cargo', ['fmt', '--check']);
run('cargo', ['test', '--locked']);
run('cargo', ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings']);
run('cargo', ['build', '--locked']);
for (const folder of ['extension', 'web', 'scripts']) {
  for (const file of readdirSync(folder).filter(name => /\.m?js$/.test(name))) run(process.execPath, ['--check', `${folder}/${file}`]);
}
run(process.execPath, ['--test', ...readdirSync('tests').filter(name => name.endsWith('.test.mjs')).map(name => 'tests/' + name)]);
if (process.argv.includes('--browser')) run(process.execPath, ['scripts/browser-smoke.mjs']);
if (process.argv.includes('--tab-capture')) run(process.execPath, ['scripts/extension-smoke.mjs']);
if (process.argv.includes('--multi-tab')) run(process.execPath, ['scripts/extension-smoke.mjs', '--multi-tab']);
if (process.argv.includes('--lan-http')) run(process.execPath, ['scripts/browser-smoke.mjs', '--lan-http']);
run('git', ['diff', '--check']);
console.log('\nAll requested checks passed. Manual Windows/tabCapture/LAN acceptance is a separate gate.');
