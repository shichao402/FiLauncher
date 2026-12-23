import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const bundle = path.join(root, 'dist/pack.mjs');
await build({ absWorkingDir: root, entryPoints: ['src/index.ts'], outfile: bundle, bundle: true,
  platform: 'node', target: 'node20', format: 'esm', legalComments: 'none' });
// 独立的 svn 工作副本准备工具（不属于池 manifest，复用同一套 svn 能力库）。
await build({ absWorkingDir: root, entryPoints: ['src/svn-workcopy.ts'], outfile: path.join(root, 'dist/svn-workcopy.mjs'), bundle: true,
  platform: 'node', target: 'node20', format: 'esm', legalComments: 'none' });
const { manifest } = await import(pathToFileURL(bundle).href);
if (manifest?.id !== 'workingCopyPool') throw new Error('工作副本池清单 ID 不合法');
writeFileSync(path.join(root, 'toolset.json'), `${JSON.stringify(manifest, null, 2)}\n`);
mkdirSync(path.join(root, 'scripts'), { recursive: true });
copyFileSync(path.join(root, 'shared/scripts/list-occupants.ps1'), path.join(root, 'scripts/list-occupants.ps1'));
