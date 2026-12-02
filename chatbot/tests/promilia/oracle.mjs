// Development acceptance only. Reviewed exact-hash upstream functions in a network-free VM.
// Never imported by the plugin. Does not copy upstream implementation into this repository.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
const {parse} = createRequire(new URL('../../plugins/kurumi-promilia/package.json', import.meta.url))('acorn');
export const REVIEWED = [
  ['/_next/static/chunks/3796-a84908559db6dc23.js', '72df2800c24a1d85eddf0a68cbbbcbc2cbf279a8129abba5df8022b3b377e6c4'],
  ['/_next/static/chunks/9738-0cea0df206fa34c3.js', '7d8049ec0e444261bd35bc6a0dd0b7783a282fa0e951380270bb0c15ec620178'],
  ['/_next/static/chunks/app/damage/page-9d6244befe002282.js', 'fd1b0ded3cc15e00a6e42c729d98d0d52f037f8019c765c3c5a59278e1992d88'],
  ['/_next/static/chunks/app/%5Bmodule%5D/%5Bid%5D/page-7e7a0bc4a7377353.js', '80b83da4decf3fec2143796ea83a9db41a907ff6689d9eeb5634ef03d2beaecf'],
  ['/_next/static/chunks/app/capture/page-5107c8e909301ace.js', '7fba7e73a79da54a207d6491086f9ac0918efa13aedb32c6661583ca9f1c053c'],
  ['/_next/static/chunks/6561-e7778cdbf51d7261.js', '165126bf76ae2bc80036461342e41f509d3c868935986f034dc1897ce37237b9'],
];
export async function oracle(root, {allowNetwork = false} = {}) {
  const approved = new Set(['31146', '28407', '49852', '33796', '84357', '71690', '68834', '72421', '75656', '85686', '43201', '50571', '51765']);
  const modules = new Map(), cache = new Map(), capture = {}, enemy = {};
  const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return; visit(node);
    for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(child => walk(child, visit)); else if (value && typeof value === 'object') walk(value, visit);
  };
  fs.mkdirSync(path.join(root, 'oracle-raw'), {recursive: true, mode: 0o700});
  for (const [route, hash] of REVIEWED) {
    const file = path.join(root, 'oracle-raw', route.split('/').at(-1)); let code;
    if (fs.existsSync(file)) code = fs.readFileSync(file, 'utf8');
    else {
      assert(allowNetwork, 'missing cached reviewed script: ' + route);
      const response = await fetch('https://promilia.wiki' + route, {redirect: 'error', signal: AbortSignal.timeout(30000)}); assert.equal(response.status, 200);
      const chunks = []; let size = 0;
      for await (const chunk of response.body) {size += chunk.length; assert(size <= 8 * 1024 * 1024); chunks.push(chunk);}
      code = Buffer.concat(chunks).toString('utf8'); assert.equal(createHash('sha256').update(code).digest('hex'), hash, 'oracle version changed');
      fs.writeFileSync(file, code, {flag: 'wx', mode: 0o600});
    }
    assert.equal(createHash('sha256').update(code).digest('hex'), hash, 'oracle version changed');
    walk(parse(code, {ecmaVersion: 'latest'}), node => {
      if (node.type !== 'Property' || !['FunctionExpression', 'ArrowFunctionExpression'].includes(node.value?.type)) return;
      const id = String(node.key.value ?? node.key.name), fn = node.value;
      if (id === '53605') {
        const helpers = fn.body.body.filter(node => node.type === 'FunctionDeclaration' && ['C', 'R'].includes(node.id.name)).map(node => code.slice(node.start, node.end)).join('\n');
        assert(helpers.includes('Math.trunc')); enemy.code = `(()=>{${helpers};return {correction:C,stat:R};})()`;
      }
      if (id === '97596') {
        const helpers = fn.body.body.filter(node => node.type === 'FunctionDeclaration' && ['d', 'h', 'm'].includes(node.id.name)).map(node => code.slice(node.start, node.end)).join('\n');
        let calculate;
        walk(fn.body, node => {if (node.type === 'FunctionExpression' && node.params.length === 2 && code.slice(node.start, node.end).includes('e.cards.map(') && (!calculate || node.end - node.start < calculate.end - calculate.start)) calculate = node;});
        assert(calculate); capture.code = `(()=>{let c=Math.fround;${helpers};return {evaluate:${code.slice(calculate.start, calculate.end)},panel:h,attempt:m};})()`;
      }
      if (!approved.has(id)) return;
      let body = code.slice(fn.body.start + 1, fn.body.end - 1);
      if (id === '43201') {
        const end = fn.body.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'W').end;
        body = code.slice(fn.body.start + 1, end) + ';t.__test={D,W,j,O,P,c,x};';
        const ui = fn.body.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'eG');
        const declarations = ui.body.body.filter(node => node.type === 'VariableDeclaration').flatMap(node => node.declarations);
        const select = (first, last) => code.slice(declarations.find(node => node.id.name === first).start, declarations.find(node => node.id.name === last).end);
        const tx = ui.body.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'tx'), ep = fn.body.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'eP');
        body += ';t.__test.ui=(r,u,h)=>{let e;const s={useMemo:f=>f()};' + code.slice(ep.start, ep.end) + ';let ' + select('tm', 'tg') + ';' + code.slice(tx.start, tx.end) + ';let ' + select('ty', 'tS') + ';return {buffs:tj,sources:tf,panels:tm,enabled:tS};};';
      }
      modules.set(id, `(function(${fn.params.map(node => node.name).join(',')}){${body}})`);
    });
  }
  const context = vm.createContext({}, {codeGeneration: {strings: false, wasm: false}});
  const load = id => {
    id = String(id); if (cache.has(id)) return cache.get(id); if (!approved.has(id)) return {};
    assert(modules.has(id), 'reviewed module absent: ' + id);
    const exports = {}, module = {exports}; cache.set(id, exports);
    const require = id => load(id);
    require.d = (target, getters) => {for (const [key, get] of Object.entries(getters)) Object.defineProperty(target, key, {enumerable: true, get});};
    require.n = value => () => value; require.o = (value, key) => Object.hasOwn(value, key);
    context.module = module; context.exports = exports; context.require = require;
    vm.runInContext(modules.get(id) + '(module,exports,require)', context, {timeout: 5000});
    return module.exports;
  };
  return {load, capture: vm.runInContext(capture.code, context, {timeout: 5000}), enemy: vm.runInContext(enemy.code, context, {timeout: 5000}), hashes: REVIEWED.map(([route, sha256]) => ({route, sha256}))};
}
