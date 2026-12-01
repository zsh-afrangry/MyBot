// The approved host release. Changing this requires the isolated upgrade contracts.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
export const OPENCLAW_RELEASE = Object.freeze(JSON.parse(fs.readFileSync(new URL('../../../config/openclaw-release.json', import.meta.url))));
if (!/^2026\.\d+\.\d+(?:-[\w.]+)?$/.test(OPENCLAW_RELEASE.version)) throw Error('Invalid approved OpenClaw release');
export const SDK_ROOT = '/home/afrangry/.npm-global/lib/node_modules/openclaw';

const SDK_PATCHES = Object.freeze([{
  kind: 'dispatch-abort',
  version: '2026.11.8',
  file: 'dist/dispatch-from-config-CIEmLnTP.mjs',
  original: '1b55ea787bd2b02ec38aa5a934345c5cea4314be4389147e4e0c1b92cf0b5549',
  patched: '6dfdf8625c20c9d53d3612e75dfb5817f12be8569e2fa0566f0a9f7ff82ee7d1',
}, {
  kind: 'dispatch-abort',
  version: '2026.11.13',
  file: 'dist/dispatch-from-config-B32cSLwf.mjs',
  original: '25ded42e5393002992b2b5b41260a47b99b21edad612b4f8beff73dbc1b0e107',
  patched: '06d03529dbb2bb385e318ff704190aa1f78f988838433f5a3a6b939894534e86',
}, {
  kind: 'notice-tools', version: '2026.11.13',
  file: 'dist/attempt-Do3m6qg9.mjs',
  original: '437307e83e76ef823ea68125f675128a4ea682eac92548c261a201cf21fa6524',
  patched: '7594685e1b900d023a72db21cac62499fc58d552a99a0e26be6ba8e8e21788f5',
}]);
export const openClawDigest = source => createHash('sha256').update(source).digest('hex');

export function readOpenClawPatches(root, release = OPENCLAW_RELEASE) {
  const {name,version} = JSON.parse(fs.readFileSync(path.join(root,'package.json')));
  if (name !== 'openclaw' || version !== release.version) {
    throw Error(`Pinned SDK is ${name}@${version}, expected openclaw@${release.version}`);
  }
  return SDK_PATCHES.filter(patch => patch.version === version).map(contract => {
    const file = path.join(fs.realpathSync(root),contract.file);
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw Error('OpenClaw patch target must be a regular file in the SDK');
    const source = fs.readFileSync(file,'utf8');
    return {...contract,file,source,digest:openClawDigest(source)};
  });
}

export function assertOpenClawRelease(root, release = OPENCLAW_RELEASE) {
  for (const patch of readOpenClawPatches(root,release)) {
    if (patch.digest !== patch.patched)
      throw Error(`OpenClaw ${release.version} ${patch.kind} patch missing or altered; verify the approved SDK artifact`);
  }
}
