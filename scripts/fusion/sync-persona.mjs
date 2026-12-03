// Sync shared persona, trusted relationships and owner-only skills. Contract: config/README.md.
// Never copies memory, personal facts, histories or credentials; no runtime/model configuration writes.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {STATE_DIR, REPO_ROOT} from './lib/runtime-paths.mjs';
import {personaFiles, applyPersonaFile, assertPersonaTarget, staleManagedSkillPaths, pruneManagedSkillFile} from './lib/persona-workspaces.mjs';

export function syncPersona(repo, state, {apply = false, diff = false, log = console.log} = {}) {
  const {files, roleFile, ownerSkillCount} = personaFiles(repo, state);
  // Validate all sources and destinations before writing or pruning anything.
  const stale = staleManagedSkillPaths(repo, state);
  const changes = [];
  for (const [file, content] of files) {
    assertPersonaTarget(file);
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) changes.push(file);
  }
  const drift = changes.length + stale.length;
  if (diff || apply) {
    for (const file of changes) log('DIFFERS ' + path.relative(state, file));
    for (const file of stale) log('STALE ' + path.relative(state, file));
    log(`role card: ${roleFile}; ${files.size - ownerSkillCount} persona file(s), ${ownerSkillCount} owner skill(s)`);
  }
  if (!drift) log(`persona in sync with ${roleFile} (${files.size} managed file(s) match)`);
  else if (!apply) log(`persona DRIFT: ${changes.length} update(s), ${stale.length} stale skill(s); run --apply`);
  else {
    for (const file of changes) applyPersonaFile(file, files.get(file));
    for (const file of stale) pruneManagedSkillFile(file);
    log(`persona applied: ${changes.length} file(s) updated, ${stale.length} stale skill(s) pruned; memory/history/model/credentials untouched`);
  }
  return {drift, changes, stale, ownerSkillCount, fileCount: files.size};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = new Set(process.argv.slice(2));
  const result = syncPersona(REPO_ROOT, STATE_DIR, {apply: argv.has('--apply'), diff: argv.has('--diff')});
  if (result.drift && !argv.has('--apply')) process.exitCode = 1;
}
