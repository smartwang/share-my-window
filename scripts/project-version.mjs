import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function readProjectVersions(root) {
  const packageVersion = readJson(join(root, 'package.json')).version;
  const manifestVersion = readJson(join(root, 'extension', 'manifest.json')).version;
  const cargo = readFileSync(join(root, 'Cargo.toml'), 'utf8');
  const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1];
  if (![packageVersion, cargoVersion, manifestVersion].every(value => typeof value === 'string' && VERSION.test(value))) {
    throw new Error('package, Cargo and extension versions must use semantic version syntax');
  }
  if (cargoVersion !== packageVersion) {
    throw new Error(`Cargo/package version mismatch (${cargoVersion} vs ${packageVersion})`);
  }
  return { serverVersion: packageVersion, cargoVersion, extensionVersion: manifestVersion };
}
