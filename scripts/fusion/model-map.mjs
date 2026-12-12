// Read-only CLI summary of Kurumi models, channel providers, voice TTS and sanitized runtime-env keys.
// No network calls, no writes, never outputs plaintext secrets. Contract: docs/33_Fusion后端Web界面.md
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {modelsOverview} from '../../chatbot/admin-web/models.mjs';

const REPO = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_RUNTIME = path.join(os.homedir(), '.openclaw-fusion');

const args = process.argv.slice(2);
const arg = flag => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const asJson = args.includes('--json');
const sourceRoot = path.resolve(arg('--source') ?? REPO);
const runtimeRoot = path.resolve(arg('--runtime') ?? DEFAULT_RUNTIME);

const data = await modelsOverview({sourceRoot, runtimeRoot});
if (asJson) {
  console.log(JSON.stringify(data, null, 2));
  process.exit(0);
}

const stateLabel = {
  set: '已配置',
  empty: '空值',
  missing: '缺失',
  partial: '部分配置',
  none: '无需密钥',
  unconfigured: '未绑定',
  unknown: '未核对',
};

console.log(`=== Kurumi 模型、渠道与运行环境总览 ===`);
console.log(`仓库与运行态对齐: ${data.aligned === true ? '一致' : data.aligned === false ? `存在 ${data.drift.length} 项漂移` : '未完整核对'}`);
if (data.drift.length) {
  for (const d of data.drift) console.log(`  ! [漂移] ${d.label}: 仓库=${d.source ?? '无'} | 运行=${d.runtime ?? '无'}`);
}

console.log(`\n[1] 主对话模型链 (1 主力 + ${data.summary.fallbackCount} Fallback)`);
for (const item of data.chatChain) {
  const extra = [
    item.api,
    item.thinking ? `thinking=${item.thinking}` : item.reasoning === false ? 'reasoning=false' : null,
    item.baseUrl,
  ].filter(Boolean).join(' · ');
  console.log(`  - ${item.label.padEnd(10)} ${item.modelRef}`);
  console.log(`      渠道=${item.providerId ?? '—'} | Key=${item.envKey ?? '—'} (${stateLabel[item.envState] ?? item.envState}) | ${extra}`);
}

console.log(`\n[2] 业务模块绑定`);
for (const b of data.bindings) {
  const flag = b.enabled === true ? '启用' : b.enabled === false ? '未启用' : '只读';
  const keys = b.envKeys?.length ? `${b.envKeys.join(',')} (${stateLabel[b.envState] ?? b.envState})` : (stateLabel[b.envState] ?? '—');
  console.log(`  - ${b.label} [${flag}] -> ${b.modelRef ?? '—'} | Key: ${keys}`);
  if (b.detail) console.log(`      ${b.detail}`);
}

console.log(`\n[3] 语音合成 (TTS)`);
const voiceFb = data.voice.fallbacks?.length ? data.voice.fallbacks.join(' → ') : '无';
console.log(`  默认音色: ${data.voice.defaultVoice ?? '未配置'} | 回退: ${voiceFb} | 日限 ${data.voice.dailyLimit ?? '—'} 条 | 单条 ≤ ${data.voice.maxTextChars ?? '—'} 字`);
for (const vp of data.voice.providers) {
  const keyInfo = vp.envKey ? `${vp.envKey} (${stateLabel[vp.envState] ?? vp.envState})` : '无需密钥';
  console.log(`  - ${vp.name} (${vp.id}, .${vp.format}, ${vp.supportsRate ? '支持语速' : '不支持语速'}, ${keyInfo})`);
  console.log(`      音色: ${vp.voices.map(v => `${v.id}${v.isDefault ? '[默认]' : ''}`).join(', ')}`);
}

console.log(`\n[4] 渠道 Provider 反向引用`);
for (const p of data.providers) {
  const uses = p.usedBy.length ? p.usedBy.map(u => u.label).join('、') : '无引用';
  console.log(`  - ${p.id} (${p.api ?? '—'}, ${p.baseUrl ?? '—'}) | Key=${p.envKey ?? '—'} (${stateLabel[p.envState] ?? p.envState})`);
  console.log(`      引用方: ${uses}`);
}

console.log(`\n[5] runtime-env.json 键值反查 (严禁明文凭据)`);
for (const k of data.env.keys) {
  const valPart = k.sensitive ? '凭据已隐藏' : (k.displayValue ?? '—');
  const uses = k.usedBy.length ? k.usedBy.map(u => u.label).join('、') : '未引用';
  const orphanTag = k.orphan ? ' [未引用]' : '';
  console.log(`  - [${k.groupLabel}] ${k.key} (${stateLabel[k.state] ?? k.state}${orphanTag}) | ${valPart}`);
  console.log(`      关联: ${uses}`);
}
