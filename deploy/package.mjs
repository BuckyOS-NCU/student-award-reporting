// Local only. Keep the release allowlist independent of any working data or host config.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, unzipSync } from 'fflate';
import { achievementTypes } from '../server/catalog.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = [
  'package.json', 'package-lock.json',
  'server/index.js', 'server/auth.js', 'server/store.js', 'server/catalog.js', 'server/field-options.json', 'server/export.js',
  'server/sso.js', 'server/counselor-directory.js', 'server/proofs.js', 'server/validate-pdf.js', 'public/sso.html', 'public/sso.js', 'public/sso.css',
  'public/index.html', 'public/app.js', 'public/styles.css', 'public/campus.svg', 'public/mark.svg',
  'node_modules/fflate/package.json', 'node_modules/fflate/LICENSE', 'node_modules/fflate/esm/index.mjs',
  'node_modules/pdf-lib/package.json', 'node_modules/pdf-lib/LICENSE.md', 'node_modules/pdf-lib/dist/pdf-lib.min.js'
];
const templates = Object.values(achievementTypes).map(({ template }) => template);
if (new Set(templates).size !== 4 || templates.length !== 4 || templates.some(name => !/^[^/\\:]+\.xlsx$/u.test(name))) {
  throw new Error('请核对四份模板的名称');
}
const files = {};
for (const name of [...sources, ...templates.map(name => `资料/报表模板/${name}`)].sort()) {
  const source = resolve(root, name);
  if (!(await lstat(source)).isFile()) throw new Error(`预期为独立文件 ${name}`);
  const bytes = await readFile(source);
  files[name.replace('资料/报表模板/', 'templates/')] = /\.(?:js|mjs|json|css|html|svg)$/u.test(name)
    ? Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n'))
    : bytes;
}
for (const dependency of ['fflate', 'pdf-lib']) {
  const folder = 'node_modules/' + dependency;
  const locked = JSON.parse(files['package-lock.json']).packages[folder];
  if (locked.version !== JSON.parse(files[folder + '/package.json']).version) {
    throw new Error(dependency + ' 安装版本与锁文件不符');
  }
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const archive = zipSync(files, { level: 6, mtime: new Date(2000, 0, 1) });
const unpacked = unzipSync(archive);
const names = Object.keys(files);
if (names.length !== Object.keys(unpacked).length || names.some(name => !files[name].equals(unpacked[name]))) {
  throw new Error('压缩包回读内容与本地文件不一致');
}
const digest = sha256(archive);
const folder = join(root, 'deploy', 'out', digest.slice(0, 16));
const filename = 'student-award-reporting.zip';
await mkdir(folder, { recursive: true });
await writeFile(join(folder, filename), archive);
await writeFile(join(folder, 'archive.sha256'), `${digest}  ${filename}\n`);
await writeFile(join(folder, 'files.sha256'), names.map(name => `${sha256(files[name])}  ${name}\n`).join(''));
console.log(`${folder}\n${names.length} 个文件，含 ${templates.length} 份原模板\nSHA-256  ${digest}`);
