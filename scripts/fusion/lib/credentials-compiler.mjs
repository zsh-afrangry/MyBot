// Layer 1 credentials master file (credentials.env) parser, validator and narrow-injection compiler.
// Pure functions + safe file helpers. Never prints or embeds plaintext secret values in reports or errors.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,120}$/u;

export const hashValue = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

/**
 * Parse a human-edited credentials.env file supporting:
 * - `# ...` full-line comments and blank lines
 * - Optional `export KEY=VALUE`
 * - Unquoted values (with optional inline ` # comment` preceded by whitespace)
 * - Single-quoted `'...'` or double-quoted `"..."` values (supporting \n, \t, \", \\ in double quotes)
 * Rejects duplicate keys and malformed lines with line numbers, without echoing secret values.
 */
export function parseCredentialsEnv(text) {
  if (typeof text !== 'string') throw Error('credentials.env content must be a string');
  const entries = {};
  const definedAt = new Map();
  const lines = text.replace(/\r\n/gu, '\n').split('\n');

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice(7).trimStart() : trimmed;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) {
      throw Error(`credentials.env syntax error at line ${lineNo}: expected KEY=VALUE`);
    }
    const key = withoutExport.slice(0, eq).trim();
    if (!ENV_KEY_PATTERN.test(key)) {
      throw Error(`credentials.env invalid key name at line ${lineNo}`);
    }
    if (definedAt.has(key)) {
      throw Error(`credentials.env duplicate key "${key}" at line ${lineNo} (first defined at line ${definedAt.get(key)})`);
    }

    const rawVal = withoutExport.slice(eq + 1).trimStart();
    let value;
    if (rawVal.startsWith('"') || rawVal.startsWith("'")) {
      const quote = rawVal[0];
      let closed = false;
      let out = '';
      for (let i = 1; i < rawVal.length; i++) {
        const ch = rawVal[i];
        if (quote === '"' && ch === '\\' && i + 1 < rawVal.length) {
          const next = rawVal[++i];
          if (next === 'n') out += '\n';
          else if (next === 't') out += '\t';
          else if (next === 'r') out += '\r';
          else out += next;
          continue;
        }
        if (ch === quote) {
          const rest = rawVal.slice(i + 1).trim();
          if (rest && !rest.startsWith('#')) {
            throw Error(`credentials.env unexpected trailing characters after closing quote for "${key}" at line ${lineNo}`);
          }
          closed = true;
          break;
        }
        out += ch;
      }
      if (!closed) {
        throw Error(`credentials.env unclosed quote for "${key}" at line ${lineNo}`);
      }
      value = out;
    } else {
      // Strip inline comment only when preceded by whitespace (so URLs with # fragments stay intact unless spaced)
      const commentIdx = rawVal.search(/\s+#/u);
      value = (commentIdx >= 0 ? rawVal.slice(0, commentIdx) : rawVal).trimEnd();
    }

    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)) {
      throw Error(`credentials.env contains control character for "${key}" at line ${lineNo}`);
    }
    entries[key] = value;
    definedAt.set(key, lineNo);
  }

  return {entries, lineCount: lines.length, keyCount: Object.keys(entries).length};
}

/**
 * Compile parsed credentials.env entries into two target files:
 * 1) runtimeEnv (for runtime-env.json): gateway, model channels, plugins, proxy — excludes paper-only keys.
 * 2) paperCredentials (for paper-credentials.json): strictly narrow-injected keys declared in paperCredentialMap.
 */
export function compileCredentials(entries, {
  paperCredentialMap = {},
  runtimeRequiredKeys = [],
  urlKeys = [],
} = {}) {
  const missingRuntime = [];
  const invalidUrls = [];
  const runtimeKeySet = new Set(runtimeRequiredKeys);
  const paperTargetEntries = Object.entries(paperCredentialMap ?? {});
  const paperSourceKeys = new Set(paperTargetEntries.map(([, srcKey]) => srcKey));

  for (const key of runtimeRequiredKeys) {
    if (!Object.hasOwn(entries, key) || !entries[key].trim()) {
      missingRuntime.push(key);
    }
  }
  for (const key of urlKeys) {
    if (!Object.hasOwn(entries, key) || !entries[key].trim()) continue;
    try {
      const parsed = new URL(entries[key].trim());
      if (!['http:', 'https:'].includes(parsed.protocol)) invalidUrls.push(key);
    } catch {
      invalidUrls.push(key);
    }
  }

  const paperCredentials = {};
  const missingPaper = [];
  for (const [targetId, sourceKey] of paperTargetEntries) {
    if (!ENV_KEY_PATTERN.test(targetId) || !ENV_KEY_PATTERN.test(sourceKey)) {
      throw Error(`Invalid paper credential mapping: ${targetId} <- ${sourceKey}`);
    }
    if (Object.hasOwn(entries, sourceKey) && entries[sourceKey].trim()) {
      paperCredentials[targetId] = entries[sourceKey].trim();
    } else {
      missingPaper.push({targetId, sourceKey});
    }
  }

  // Runtime env includes all non-empty entries EXCEPT keys that are exclusively referenced by paperCredentialMap
  // and not needed by runtime/gateway/plugins/proxy.
  const runtimeEnv = {};
  for (const [key, value] of Object.entries(entries)) {
    const isPaperOnly = paperSourceKeys.has(key) && !runtimeKeySet.has(key) && !isAlwaysRuntimeKey(key);
    if (isPaperOnly) continue;
    runtimeEnv[key] = value;
  }

  return {
    runtimeEnv,
    paperCredentials,
    missingRuntime,
    missingPaper,
    invalidUrls,
  };
}

function isAlwaysRuntimeKey(key) {
  return /^(?:OPENCLAW_GATEWAY_TOKEN|TAVILY_API_KEY|QWEATHER_|AI_VARIFLIGHT_KEY|CMCP_VARIFLIGHT_KEY|KURUMI_MAIL_|KURUMI_IMAP_|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|http_proxy|https_proxy|no_proxy)$/u.test(key);
}

/**
 * Compare desired vs current flat JSON maps without ever returning plaintext values.
 */
export function diffSecretMaps(desired, current) {
  const added = [];
  const changed = [];
  const removed = [];
  const cur = current ?? {};
  for (const [key, val] of Object.entries(desired)) {
    if (!Object.hasOwn(cur, key)) {
      added.push(key);
    } else if (cur[key] !== val) {
      changed.push(key);
    }
  }
  for (const key of Object.keys(cur)) {
    if (!Object.hasOwn(desired, key)) removed.push(key);
  }
  return {
    aligned: added.length === 0 && changed.length === 0 && removed.length === 0,
    added: added.sort(),
    changed: changed.sort(),
    removed: removed.sort(),
  };
}

function formatEnvValue(value) {
  const s = String(value ?? '');
  if (s === '') return '';
  if (/[\s#'"`\\]/u.test(s)) {
    return `"${s.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\n/gu, '\\n')}"`;
  }
  return s;
}

/**
 * Generate a clean, commented initial credentials.env from existing runtime-env.json + paper-credentials.json.
 * Pure string generator; caller writes with mode 0600 and never logs the text.
 */
export function renderInitialCredentialsEnv({runtimeEnv = {}, paperCredentials = {}} = {}) {
  const lines = [
    '# Kurumi Fusion 凭据与渠道地址总表（第 1 层 · 私密文件 0600，绝不提交进 Git）',
    '#',
    '# 用法：',
    '#   1. 本文件是唯一手工编辑的私密总表；支持 # 注释与空行分组，禁止重复 Key。',
    '#   2. 纯数字标号（如 BASEURL1 / BASEURL1_APIKEY1）或语义化键名均可，用 # 注释说明对应渠道。',
    '#   3. 并发、预算、上下文、思考强度、模型名与槽位映射在仓库 config/model-routing.json 中维护，不放这里。',
    '#   4. 修改后执行：',
    '#        node scripts/fusion/sync-credentials.mjs --diff',
    '#        node scripts/fusion/sync-credentials.mjs --apply',
    '#      自动编译生成 runtime-env.json 与 paper-credentials.json，然后按需重启 kurumi-fusion.service。',
    '',
  ];

  const used = new Set();
  const emitGroup = (title, note, keys, sourceObj) => {
    const present = keys.filter(k => Object.hasOwn(sourceObj, k) && !used.has(k));
    if (!present.length) return;
    lines.push(`# ============================================================================`);
    lines.push(`# ${title}`);
    if (note) lines.push(`# ${note}`);
    lines.push(`# ============================================================================`);
    for (const k of present) {
      used.add(k);
      lines.push(`${k}=${formatEnvValue(sourceObj[k])}`);
    }
    lines.push('');
  };

  const rtKeys = Object.keys(runtimeEnv).sort();
  const proxyKeys = rtKeys.filter(k => /^(?:http|https|no|all)_proxy$/iu.test(k));
  const gatewayKeys = rtKeys.filter(k => k === 'OPENCLAW_GATEWAY_TOKEN');
  const businessKeys = rtKeys.filter(k => /^(?:TAVILY_API_KEY|QWEATHER_|AI_VARIFLIGHT_KEY|CMCP_VARIFLIGHT_KEY|KURUMI_MAIL_|KURUMI_IMAP_)/u.test(k));
  const modelKeys = rtKeys.filter(k => !proxyKeys.includes(k) && !gatewayKeys.includes(k) && !businessKeys.includes(k));

  emitGroup('1. 模型与语音渠道（URL 与 API Key 单点存放，具体槽位映射见 config/model-routing.json）',
    '新增中转站可直接按数字编号添加，例如 BASEURL1= / BASEURL1_APIKEY1=，配合 # 注释说明即可。',
    modelKeys, runtimeEnv);

  const paperOnlyKeys = Object.keys(paperCredentials).filter(k => !Object.hasOwn(runtimeEnv, k)).sort();
  const sharedPaperKeys = Object.keys(paperCredentials).filter(k => Object.hasOwn(runtimeEnv, k)).sort();
  lines.push('# ============================================================================');
  lines.push('# 2. 论文翻译专用凭据（窄注入隔离说明）');
  lines.push('# 实际运行机制：论文翻译 Python 子进程在 Bubblewrap 沙箱内运行，不能读取整个 runtime-env.json。');
  lines.push('# sync-credentials.mjs --apply 会按 config/model-routing.json 的 slots.papers.credentialMap');
  lines.push('# 仅抽取论文翻译所需键，原子生成 0600 的 paper-credentials.json，保持沙箱窄注入隔离。');
  if (sharedPaperKeys.length) {
    lines.push(`# 以下键同时被主运行时使用，已在上方定义并自动复用：${sharedPaperKeys.join(', ')}`);
  }
  lines.push('# ============================================================================');
  for (const k of paperOnlyKeys) {
    used.add(k);
    lines.push(`${k}=${formatEnvValue(paperCredentials[k])}`);
  }
  lines.push('');

  emitGroup('3. 网关与业务插件凭据（搜索、天气、航班、邮箱）', null, [...gatewayKeys, ...businessKeys], runtimeEnv);
  emitGroup('4. 网络代理配置', '供 web_fetch、论文 PDF 受控下载及 Gateway 网络使用。', proxyKeys, runtimeEnv);

  return lines.join('\n').replace(/\n{3,}/gu, '\n\n').trimEnd() + '\n';
}

export function assertRegularPrivateFile(filePath) {
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw Error(`Refusing non-regular or symlink file: ${path.basename(filePath)}`);
  }
  if (stat.mode & 0o077) {
    throw Error(`Private file must have mode 0600: ${path.basename(filePath)}`);
  }
  return stat;
}

export function writeFileAtomic0600(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, {mode: 0o600, flag: 'wx'});
    fs.renameSync(tmp, filePath);
  } finally {
    fs.rmSync(tmp, {force: true});
  }
}
