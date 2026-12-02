// Applies hash-pinned compatibility fixes to an explicitly selected, stopped SDK installation.
import fs from 'node:fs';
import path from 'node:path';
import {openClawDigest,readOpenClawPatches} from './lib/openclaw-release.mjs';

const [flag,root,...extra] = process.argv.slice(2);
if (flag !== '--sdk' || !path.isAbsolute(root ?? '') || extra.length) {
  throw Error('Usage: node scripts/fusion/patch-openclaw.mjs --sdk <absolute SDK directory>');
}

const patches = readOpenClawPatches(root);
if (!patches.length) throw Error('This OpenClaw release does not have compatibility patches');
// Validate all inputs before writing any file.
for (const patch of patches) if (![patch.original,patch.patched].includes(patch.digest)) throw Error('OpenClaw patch input does not match the approved file: '+patch.kind);
for (const patch of patches) {
  if (patch.digest === patch.patched) {
    console.log('OpenClaw '+patch.kind+' patch already applied');
  } else {
    const source = patch.source.replace(patch.replacement.from,patch.replacement.to);
    if (openClawDigest(source) !== patch.patched) throw Error('OpenClaw patch output does not match the approved fix');

    const staging = fs.mkdtempSync(path.join(path.dirname(patch.file),'.openclaw-'+patch.kind+'-'));
    try {
      const staged = path.join(staging,path.basename(patch.file));
      fs.writeFileSync(staged,source,{flag:'wx'});
      fs.chmodSync(staged,fs.statSync(patch.file).mode & 0o777);
      if (openClawDigest(fs.readFileSync(patch.file)) !== patch.original) throw Error('OpenClaw patch target changed while staging');
      fs.renameSync(staged,patch.file);
    } finally {
      fs.rmSync(staging,{recursive:true,force:true});
    }
    console.log(`Applied OpenClaw ${patch.version} ${patch.kind} patch`);
  }
}
