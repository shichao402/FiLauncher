import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '../..');
const dest = path.resolve(import.meta.dirname, '../src-tauri/resources/toolset-runtime');
const engine = path.join(root, 'pool-engine');
execFileSync(process.execPath, [path.join(engine, 'scripts/build.mjs')], { stdio: 'inherit' });
// 每次重建，避免旧版本留下的文件被打进安装包
fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
for (const file of ['toolset.py', 'requirements.txt']) {
  fs.copyFileSync(path.join(root, file), path.join(dest, file));
}
fs.cpSync(path.join(root, 'fitoolset'), path.join(dest, 'fitoolset'), {
  recursive: true, filter: p => !p.includes('__pycache__'),
});
fs.cpSync(path.join(root, 'builtin-tools'), path.join(dest, 'builtin-tools'), {
  recursive: true,
});
if (fs.existsSync(path.join(root, 'skills'))) {
  fs.cpSync(path.join(root, 'skills'), path.join(dest, 'skills'), {
    recursive: true,
    filter: p => !p.includes('__pycache__'),
  });
}
fs.mkdirSync(path.join(dest, 'scripts'), { recursive: true });
fs.copyFileSync(path.join(root, 'scripts/prepare-python.py'), path.join(dest, 'scripts/prepare-python.py'));

// 安装包只包含本次从本仓库源码构建的产物，不复制源码、测试或 node_modules。
for (const rel of ['dist/pack.mjs', 'dist/svn-workcopy.mjs', 'toolset.json', 'scripts/list-occupants.ps1']) {
  const target = path.join(dest, 'pool-engine', rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(engine, rel), target);
}
