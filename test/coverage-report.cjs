/**
 * Merge coverage snapshots from all replicas and enforce the four global coverage thresholds.
 */

const assert = require('node:assert/strict');
const { readdirSync, mkdirSync, copyFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const root = '/test-results';
const raw = join(root, 'raw');
const merged = join(root, 'merged');
mkdirSync(merged, { recursive: true });
// Require evidence from both HTTP replicas and all three background workers.
const folders = readdirSync(raw, { withFileTypes: true })
  .filter((entry) => entry.isDirectory());
assert.ok(folders.filter((f) => f.name.startsWith('api-')).length >= 2, 'missing API coverage replicas');
assert.ok(folders.filter((f) => f.name.startsWith('worker-')).length >= 3, 'missing worker coverage replicas');
assert.ok(folders.some((f) => f.name === 'unit'), 'missing unit coverage');
for (const folder of folders) {
  const dir = join(raw, folder.name);
  const files = readdirSync(dir).filter((name) => /^coverage-.*\.json$/.test(name));
  assert.ok(files.length > 0, 'no coverage snapshots in ' + folder.name);
  for (const name of files) copyFileSync(join(dir, name), join(merged, folder.name + '-' + name));
}
// Include every compiled application file, even files that no test executed.
// Do not count test code, dependencies or generated Prisma Client.
const args = [
  '--all',
  '--src', 'dist',
  '--include', 'dist/**/*.js',
  '--temp-directory', merged,
  '--reports-dir', join(root, 'coverage'),
];
function c8(command, extra) {
  const run = spawnSync(
    process.execPath,
    ['node_modules/c8/bin/c8.js', command, ...args, ...extra],
    { stdio: 'inherit' },
  );
  assert.equal(run.status, 0, 'coverage command failed: ' + command);
}
c8('report', ['--reporter=text', '--reporter=html', '--reporter=json-summary', '--reporter=lcov']);
c8('check-coverage', ['--lines=80', '--branches=80', '--functions=80', '--statements=80']);
