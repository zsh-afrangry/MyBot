// 文档链接检查（离线、只读）：Markdown 相对链接与标题锚点、代码里引用的 docs/<编号>_*.md 路径都必须存在。
// 对应规范：AGENTS.md「文档管理规范 › 标题与链接」；这是该规范允许的唯一文档检查脚本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const files = [...new Set(
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {cwd: root, encoding: 'utf8'})
    .split('\0').filter(Boolean).filter(f => fs.existsSync(path.join(root, f))),
)];

const slug = s => s.replace(/`/g, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '').replace(/\s/g, '-');
const anchorCache = new Map();

function anchors(rel) {
  if (anchorCache.has(rel)) return anchorCache.get(rel);
  const set = new Set();
  const seen = new Map();
  let fenced = false;
  for (const line of fs.readFileSync(path.join(root, rel), 'utf8').split('\n')) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    const m = !fenced && line.match(/^#{1,6}\s+(.*)$/);
    if (!m) continue;
    const base = slug(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    set.add(n ? `${base}-${n}` : base);
  }
  anchorCache.set(rel, set);
  return set;
}

function brokenMarkdownLinks() {
  const broken = [];
  for (const rel of files.filter(f => f.endsWith('.md'))) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('/')) continue;
      const [rawPath, rawAnchor] = href.split('#');
      let target;
      let anchor;
      try {
        target = rawPath ? path.normalize(path.join(path.dirname(rel), decodeURIComponent(rawPath))) : rel;
        anchor = rawAnchor === undefined ? undefined : decodeURIComponent(rawAnchor);
      } catch {
        broken.push(`${rel} -> ${href}（无法解码）`);
        continue;
      }
      if (!fs.existsSync(path.join(root, target))) { broken.push(`${rel} -> ${href}（文件不存在）`); continue; }
      if (anchor !== undefined && target.endsWith('.md') && !anchors(target).has(anchor)) broken.push(`${rel} -> ${href}（锚点不存在）`);
    }
  }
  return broken;
}

function brokenCodeDocRefs() {
  const broken = new Set();
  for (const rel of files.filter(f => /\.(m?js|cjs|ts|sh|json)$/.test(f) && !f.startsWith('chatbot/tests/admin-web/'))) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const [ref] of text.matchAll(/docs\/\d+_[^\s「」#)'"`<>,;:]+?\.md/g)) {
      if (!fs.existsSync(path.join(root, ref))) broken.add(`${rel}: ${ref}`);
    }
  }
  return [...broken];
}

test('Markdown 相对链接与标题锚点均存在', () => {
  assert.deepEqual(brokenMarkdownLinks(), []);
});

test('代码与脚本中引用的 docs/<编号>_*.md 路径均存在', () => {
  assert.deepEqual(brokenCodeDocRefs(), []);
});

test('编号文档的文件名与一级标题（去掉空格）一致', () => {
  const mismatched = [];
  for (const rel of files.filter(f => /^docs\/\d+_[^/]+\.md$/.test(f))) {
    const h1 = fs.readFileSync(path.join(root, rel), 'utf8').match(/^# (.+)$/m)?.[1] ?? '';
    const name = path.basename(rel, '.md').replace(/^\d+_/, '');
    if (h1.replace(/\s/g, '') !== name) mismatched.push(`${rel}: ${h1}`);
  }
  assert.deepEqual(mismatched, []);
});
