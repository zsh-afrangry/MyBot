import {h, div, p, icon, chip, mono, muted, button, link, stack, heading, panel, empty, table, tabs, field, select,
  time, eventState, aligned, banner, markdown, dialog, notice} from './components.js';

const routeOf = (name, params = {}) => {
  const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== null && value !== undefined && value !== ''));
  return name + (search.size ? '?' + search : '');
};
const auditLabel = {member: 'QQ 白名单', mail: '邮件收件人', mail_sender: '邮件发件人', persona: '人格素材'};
const operationLabel = {add: '新增', edit: '更新', remove: '移除'};
const serviceIcons = {fusion: 'layers', snowluma: 'link', onebot: 'user', km: 'bank', web: 'home'};
const sourceLabels = {on: ['已配置启用', 'green'], off: ['停用', 'neutral'], unconfigured: ['未配置', 'neutral'],
  unknown: ['不可核对', 'amber'], planned: ['需求', 'blue'], read: ['可查看', 'neutral']};
const sourceState = value => chip(...(sourceLabels[value] ?? sourceLabels.unknown));
const toggle = val => val === true ? chip('开启', 'green') : val === false ? chip('关闭') : chip('未获取', 'amber');
const action = label => div('row-name', h('strong', null, label));
const errorLine = () => h('p', {class: 'form-error', role: 'alert', hidden: true});
const showError = (el, error) => {el.textContent = error.message; el.hidden = false;};

function serviceChip(s, qq) {
  if (s.id === 'onebot' && qq) return qq.online && qq.good ? chip('QQ 在线', 'green') : chip(qq.online ? 'QQ 状态异常' : 'QQ 离线', 'red');
  if (s.reachable) return chip('端口可达', 'green');
  if (s.reachable === false) return chip('端口不可达', 'red');
  if (s.systemd.active === 'active') return chip('服务运行', 'green');
  if (s.systemd.active === 'failed') return chip('服务异常', 'red');
  return chip('未确认', 'amber');
}

function serviceRows(data) {
  return div('service-list', data.services.map(s => div('service-row',
    div('service-symbol', icon(serviceIcons[s.id] ?? 'system')),
    div('service-name', h('strong', null, s.name), h('small', null, s.detail)),
    div('service-port', mono(s.port ? ':' + s.port : '—')), serviceChip(s, data.qq))));
}

function changeRows(rows, full = false) {
  if (!rows.length) return div('quiet-empty', icon('clock'), '暂无从管理台保存的变更。');
  return div('activity', rows.map(row => div('activity-row', div('activity-icon', icon(row.kind === 'persona' ? 'soul' : 'shield')),
    div('activity-name', h('strong', null, (operationLabel[row.operation] ?? '变更') + ' · ' + (auditLabel[row.kind] ?? '设置')),
      h('small', null, row.target, full && row.sourceRevision ? ' · 修订 ' + row.sourceRevision : '')),
    h('time', {datetime: row.at}, time(row.at, !full)))));
}

function metric(label, value, detail, ico, tone, to) {
  return h('a', {class: 'metric', href: '#' + to},
    div('metric-top', div('metric-icon ' + tone, icon(ico)), icon('chevron', 'onhover')),
    h('strong', {class: 'metric-value'}, value ?? '—'),
    h('span', {class: 'metric-label'}, label), h('small', null, detail));
}

export async function overview({api}) {
  const data = await api('/overview');
  const qq = data.services.qq;
  const count = data.services.services.filter(s => s.reachable === true).length;
  return stack(
    div('hero',
      div('hero-graphics', div('orbit o1'), div('orbit o2'), div('orbit o3'),
        div('orbit-kernel', h('img', {src: '/mark.svg', alt: '', width: 88, height: 88})), div('orbit-dot a'), div('orbit-dot b'), div('orbit-dot c')),
      div('hero-copy',
        div('hero-kicker', h('i'), 'KURUMI FUSION / 01'),
        h('h1', null, 'Kurumi 管理台'),
        p('在一处查看她的世界：角色陪伴、工作助手与背后的运行服务。'),
        div('hero-actions', link('浏览项目地图', 'modules', {kind: 'hero-primary', arrow: true}), link('查看链路日志', 'logs', {kind: 'hero-secondary'})),
        div('hero-meta', data.release ? h('span', null, 'OpenClaw ', data.release) : null,
          data.model ? h('span', null, data.model) : null,
          h('span', null, h('i', {class: qq?.online && qq.good ? 'online-dot' : 'unknown-dot'}),
            qq?.online && qq.good ? 'QQ 在线' : qq ? 'QQ 状态需查看' : 'QQ 状态未探测')))),
    div('metrics',
      metric('本机端点可达', count + ' / ' + data.services.services.length, '查看服务与端口', 'system', 'rose', 'system'),
      metric('已启用插件', data.runtimeAvailable ? data.counts.plugins : null,
        data.runtimeAvailable ? data.counts.agents + ' 个运行 Agent' : '运行配置不可读', 'layers', 'lavender', 'modules'),
      metric('源配置身份', data.counts.identities, data.accessAligned === false ? '有身份变更待同步' : 'QQ 白名单与邮件收件人', 'shield', 'ochre', 'access'),
      metric('长期记忆', data.memory.available ? data.memory.facts : null,
        data.memory.available ? data.memory.summaries + ' 条有效近期摘要' : '记忆状态待核对', 'memory', 'mint', 'memory')),
    div('dashboard-grid',
      panel('运行拓扑', 'Fusion、QQ 和独立服务的本机状态', serviceRows(data.services), link('运行详情', 'system', {arrow: true})),
      stack(
        panel('待同步检查', '对照仓库意图与当前运行副本',
          div('check-list',
            h('a', {href: '#persona'}, div('', h('strong', null, '人格投影'), h('small', null, '主人和成员的受管文件')), aligned(data.personaAligned)),
            h('a', {href: '#access'}, div('', h('strong', null, '身份与收件人'), h('small', null, '仓库名单与运行策略')), aligned(data.accessAligned)))),
        panel('最近变更', '从本管理台保存的记录', changeRows(data.audit), link('全部', 'access/audit', {arrow: true})))),
    div('page-note', icon('clock'), '探测时间 ', time(data.services.at, true), ' · 北京时间'));
}

function rolePreview(before, after) {
  const a = before.split('\n'), b = after.split('\n');
  let head = 0, tail = 0;
  while (head < Math.min(a.length, b.length) && a[head] === b[head]) head++;
  while (tail < Math.min(a.length, b.length) - head && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++;
  const left = a.slice(head, a.length - tail), right = b.slice(head, b.length - tail);
  if (left.length * right.length > 65000 || left.length + right.length > 1200) {
    return div('compare-grid', div('', h('h3', null, '原文件'), h('pre', {class: 'compare-value'}, before)),
      div('', h('h3', null, '保存后'), h('pre', {class: 'compare-value'}, after)));
  }
  const size = right.length + 1, grid = new Uint16Array((left.length + 1) * size), rows = [];
  for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--) {
    grid[i * size + j] = left[i] === right[j] ? grid[(i + 1) * size + j + 1] + 1
      : Math.max(grid[(i + 1) * size + j], grid[i * size + j + 1]);
  }
  if (head) rows.push(div('diff-skip', '… ' + head + ' 行开头保持原样'));
  for (let i = 0, j = 0; i < left.length || j < right.length;) {
    if (i < left.length && j < right.length && left[i] === right[j]) {rows.push(div('diff-row', '  ' + left[i])); i++; j++;}
    else if (i < left.length && (j >= right.length || grid[(i + 1) * size + j] >= grid[i * size + j + 1])) {
      rows.push(div('diff-row minus', '− ' + left[i++]));
    } else rows.push(div('diff-row plus', '+ ' + right[j++]));
  }
  if (tail) rows.push(div('diff-skip', '… ' + tail + ' 行结尾保持原样'));
  return div('diff', rows);
}

function compared(before, after) {
  const show = v => v == null ? '（无）' : typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  return div('compare-grid', div('', h('h3', null, '修改前'), h('pre', {class: 'compare-value'}, show(before))),
    div('', h('h3', null, '保存后'), h('pre', {class: 'compare-value'}, show(after))));
}

async function confirmChange(ctx, input) {
  const preview = await ctx.api('/change/preview', input);
  const err = errorLine();
  const el = dialog('确认保存 · ' + preview.label, '请核对实际写入内容。预览自生成起 5 分钟内有效。',
    preview.kind === 'persona' ? rolePreview(preview.before, preview.after) : compared(preview.before, preview.after),
    banner('只保存到仓库', preview.sourceRevision
      ? '权限修订将更新到 ' + preview.sourceRevision + '。运行名单要按配置同步流程生效。'
      : '将修改选中的源素材。请按人格同步流程更新各工作区的受管文件。'),
    err, div('dialog-actions', button('取消', () => el.close(), {kind: 'ghost'}), button('确认保存', async event => {
      const btn = event.currentTarget;
      btn.disabled = true;
      err.hidden = true;
      try {
        const result = await ctx.api('/change/commit', {id: preview.id});
        el.close();
        notice(result.recorded ? '已保存到仓库 · 等待同步' : '源文件已保存，变更记录未能写入。', result.recorded ? '' : 'warning');
        ctx.reload();
      } catch (error) {showError(err, error);}
    }, {kind: 'primary', icon: 'check'})));
}

export async function persona(ctx) {
  const data = await ctx.api('/persona');
  const slot = data.slots.some(s => s.key === ctx.part) ? ctx.part : 'soul';
  const meta = data.slots.find(s => s.key === slot);
  if (!meta) return heading('配置 / 人格', '人格与关系', '暂无可用的共享角色素材。');
  const file = await ctx.api('/persona/' + slot);
  const editor = h('textarea', {id: 'role-editor', class: 'role-editor', spellcheck: 'false', value: file.text,
    'aria-label': 'Markdown 素材内容', maxlength: '65536'});
  const stats = h('span', {class: 'muted small'});
  const preview = div('role-read', markdown(file.text));
  preview.hidden = true;
  const err = errorLine();
  const save = button('预览变更', async () => {
    err.hidden = true;
    save.disabled = true;
    try {await confirmChange(ctx, {kind: 'persona', slot, revision: file.revision, personaRevision: file.personaRevision, text: editor.value});}
    catch (error) {showError(err, error);}
    finally {save.disabled = editor.value === file.text;}
  }, {kind: 'primary', icon: 'check', disabled: true});
  const stat = () => {
    save.disabled = editor.value === file.text;
    stats.textContent = editor.value.split('\n').length + ' 行 · ' + new TextEncoder().encode(editor.value).length + ' 字节' + (save.disabled ? '' : ' · 未保存');
  };
  editor.addEventListener('input', stat);
  stat();
  const modes = div('segmented');
  modes.append(button('编辑', () => {
    editor.hidden = false; preview.hidden = true;
    modes.dataset.reading = 'no'; editor.focus();
  }), button('阅读预览', () => {
    preview.replaceChildren(markdown(editor.value)); editor.hidden = true; preview.hidden = false;
    modes.dataset.reading = 'yes';
  }));

  return stack(
    heading('配置 / 角色陪伴', '人格与关系', data.identity + ' 的角色卡与关系素材。共享人格与按身份投影的关系在同一处查看。', aligned(data.aligned)),
    tabs(data.slots.map(s => [s.key, s.label]), slot, id => 'persona/' + id),
    div('detail-grid',
      panel(meta.target, null, stack(
        div('editor-header', mono(file.source), modes),
        editor, preview, err,
        div('action-line', stats, div('actions', button('还原编辑', () => {
          editor.value = file.text; if (!preview.hidden) preview.replaceChildren(markdown(file.text)); stat();
        }, {kind: 'ghost'}), save))),
      chip('Markdown')),
      stack(
        panel('人格投影', '按身份核对四份受管文件', projectionList(data.workspaces)),
        panel('生效方式', '修改的是配置声明选中的源素材。', stack(
          p('SOUL 面向所有已登记身份；主人和成员关系分别投影到各自的 USER.md。', 'small muted'),
          p('保存后核对差异，确认后用现有人格同步流程应用。', 'small muted'),
          h('pre', {class: 'command'}, 'node scripts/fusion/sync-persona.mjs --diff'),
          link('查看人格契约', 'modules/doc/25', {arrow: true}))))));
}

function projectionList(workspaces) {
  if (!workspaces.length) return p('源配置无法生成投影。请用人格同步命令核对。', 'small muted');
  const status = {match: () => chip('已同步', 'green'), different: () => chip('待同步', 'amber'),
    missing: () => chip('未投影', 'amber'), unavailable: () => chip('未读取', 'amber')};
  return div('agent-list', workspaces.map((workspace, i) =>
    h('details', {open: i === 0}, h('summary', null, h('strong', null, workspace.label), icon('down', 'detail-arrow')),
      div('plain-rows', workspace.files.map(row =>
        div('plain-row', div('inline', icon('file'), mono(row.name)), status[row.state]()))))));
}

const permissionLabels = {'chat.use': '使用私聊', 'commands.basic': '基本命令', 'search.use': '搜索与抓取',
  'qq.reply': '接收文本回复', 'qq.file.reply': '接收文件回复', 'qq.notify': '接收通知',
  'papers.import': '导入论文', 'papers.read': '查看论文', 'papers.translate': '翻译论文', 'papers.cancel': '取消翻译'};
const active = r => !r?.enabled ? chip('停用') : r.expiresAt && Date.parse(r.expiresAt) <= Date.now()
  ? chip('已到期', 'amber') : !r.permissions?.['chat.use'] ? chip('无私聊准入') : chip('启用', 'green');

function datetimeLocal(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return '';
  return new Date(Date.parse(value) + 8 * 3600000).toISOString().slice(0, 16);
}

function memberForm(ctx, data, row = null) {
  const input = h('input', {type: 'text', inputmode: 'numeric', pattern: '[0-9]{5,12}', required: true,
    maxlength: '12', value: row?.qq ?? '', readOnly: row ? true : undefined, placeholder: '5–12 位数字'});
  const enabled = h('input', {type: 'checkbox', checked: row?.enabled ?? false});
  const note = h('textarea', {rows: '2', maxlength: '500', value: row?.note ?? '', placeholder: '可选：例如便于识别的称呼'});
  const expires = h('input', {type: 'datetime-local', value: datetimeLocal(row?.expiresAt)});
  const permissionInputs = data.sharedPermissions.map(perm =>
    [perm, h('input', {type: 'checkbox', checked: row?.permissions?.[perm] === true})]);
  const err = errorLine();
  const el = dialog(row ? '编辑成员' : '新增 QQ 成员',
    row ? '按 QQ 号维护此成员。主人及群聊准入不在这张表单内。' : '请显式选权限和是否启用。新成员初始不授予任何权限。');
  const submit = button('预览变更', undefined, {submit: true, kind: 'primary', icon: 'arrow'});
  el.querySelector('.dialog-body').append(h('form', {onsubmit: async event => {
    event.preventDefault();
    err.hidden = true;
    submit.disabled = true;
    try {
      const original = datetimeLocal(row?.expiresAt);
      const nextExpiry = original === expires.value ? row?.expiresAt ?? null : expires.value ? expires.value + ':00+08:00' : null;
      await confirmChange(ctx, {kind: 'member', operation: row ? 'edit' : 'add', qq: input.value.trim(), revision: data.revision,
        enabled: enabled.checked, note: note.value, expiresAt: nextExpiry, permissions: permissionInputs.filter(([, c]) => c.checked).map(([key]) => key)});
    } catch (error) {showError(err, error);}
    finally {submit.disabled = false;}
  }}, div('form-stack',
    div('form-columns', field('QQ 号', input), field('到期时间（北京时间）', expires, '留空为不过期')),
    field('备注', note), h('label', {class: 'check-item'}, enabled, h('span', null, '启用此身份')),
    h('fieldset', {class: 'permission-grid'}, h('legend', null, '可分配的共享权限'), permissionInputs.map(([key, control]) =>
      h('label', {class: 'check-item permission'}, control, div('', permissionLabels[key] ?? key, h('small', null, key))))),
    err, div('dialog-actions', button('取消', () => el.close(), {kind: 'ghost'}), submit))));
}

function emailForm(ctx, data, addr = null, kind = 'mail') {
  const sender = kind === 'mail_sender';
  const input = h('input', {type: 'email', required: true, maxlength: '254', value: addr ?? '', placeholder: 'name@example.com'});
  const err = errorLine();
  const el = dialog(addr ? (sender ? '更新邮件发件人' : '更新邮件收件人') : (sender ? '新增邮件发件人' : '新增邮件收件人'),
    sender ? '按完整发件邮箱地址维护。同步后收件箱信任状态按新名单判定。' : '按完整邮箱地址维护。保存名单不会发送邮件。');
  const submit = button('预览变更', undefined, {submit: true, kind: 'primary', icon: 'arrow'});
  el.querySelector('.dialog-body').append(h('form', {onsubmit: async event => {
    event.preventDefault(); submit.disabled = true; err.hidden = true;
    try {
      await confirmChange(ctx, {kind, operation: addr ? 'edit' : 'add', address: addr,
        nextAddress: input.value, revision: data.revision});
    } catch (error) {showError(err, error);}
    finally {submit.disabled = false;}
  }}, div('form-stack', field('邮箱地址', input), err,
    div('dialog-actions', button('取消', () => el.close(), {kind: 'ghost'}), submit))));
}

function permissionMatrix(data) {
  const names = data.rows.map(r => r.source);
  const sourceLabel = perm => permissionLabels[perm] ?? perm;
  const filter = h('input', {type: 'search', placeholder: '搜索权限名…', 'aria-label': '搜索权限名'});
  const content = div('');
  const update = () => {
    const term = filter.value.trim().toLowerCase();
    const filtered = data.permissions.filter(perm => (perm + ' ' + sourceLabel(perm)).toLowerCase().includes(term));
    content.replaceChildren(table(['权限键', '类别', ...names.map(row => row.role === 'owner' ? '主人' : row.qq)], filtered.map(perm =>
      [div('row-title', mono(perm), permissionLabels[perm] ? h('small', null, sourceLabel(perm)) : null),
        data.sharedPermissions.includes(perm) ? chip('共享', 'blue') : chip('主人专用'),
        ...names.map(row => row.permissions[perm] ? chip('允许', 'green') : muted('—'))])));
  };
  filter.addEventListener('input', update); update();
  return panel('权限矩阵', '展示仓库声明。实际准入还取决于启用状态、到期时间和宿主工具上限。', content, filter);
}

function protectedLists(data) {
  const status = (list, value) => !list ? chip('未读取', 'amber') : list.includes(value) ? chip('已登记', 'green') : chip('未登记');
  const list = (title, detail, entry) => panel(title, detail, table(['条目', '仓库', '运行副本'],
    [...new Set([...(entry.source ?? []), ...(entry.runtime ?? [])])].sort().map(value =>
      [mono(value), status(entry.source, value), status(entry.runtime, value)]),
    entry.source && entry.runtime ? '没有附加条目' : '未读取到名单'), aligned(entry.aligned));

  return stack(
    list('主人附加工具', '显式登记的工具名。实际执行仍受宿主和业务权限限制。', data.tools));
}

export async function access(ctx) {
  const view = ['members', 'recipients', 'senders', 'managed', 'matrix', 'audit'].includes(ctx.part) ? ctx.part : 'members';
  if (view === 'audit') {
    const data = await ctx.api('/audit');
    return stack(heading('配置 / 变更记录', '变更记录', '最近 50 条管理台的源文件保存记录。'), accessTabs(view),
      panel('保存记录', '由本管理台记录，目标地址和 QQ 标识最小化展示。', changeRows(data.rows, true)));
  }
  if (view === 'managed') {
    const data = await ctx.api('/whitelist/managed');
    return stack(heading('配置 / 访问控制', '身份与白名单', '核对工具权限与身份名单的仓库声明和运行副本。'),
      accessTabs(view), protectedLists(data), link('查看受管名单的维护规则', 'modules/doc/24', {arrow: true}));
  }
  const data = await ctx.api('/whitelist');
  const remove = async (kind, value) => {
    try {await confirmChange(ctx, {kind, operation: 'remove', revision: data.revision, ...(kind === 'member' ? {qq: value} : {address: value})});}
    catch (error) {notice(error.message, 'warning');}
  };
  const drift = data.aligned === true ? null : banner('源配置与运行副本', data.runtimeRevision === null
    ? '没有读到有效的运行策略；当前只显示仓库配置。'
    : '这里保存仓库意图。先审阅配置差异，按同步流程应用，成员工作区按身份管理契约准备。', 'warning');

  const emailPanel = (kind, title, intro, emptyText, addLabel, field) => {
    const owner = data.rows.find(r => r.source.role === 'owner');
    const now = owner?.source?.[field] ?? [];
    const eff = owner?.effective ? (owner.effective[field] ?? []) : null;
    const addresses = [...new Set([...now, ...(eff ?? [])])];
    return panel(title, intro, table(['邮件地址', '仓库', '运行副本', '操作'],
      addresses.map(address => [mono(address), now.includes(address) ? chip('已登记', 'green') : chip('已移除', 'amber'),
        eff === null ? chip('未读取') : eff.includes(address) ? chip('已登记', 'green') : chip('未登记'),
        now.includes(address) ? div('actions',
          button('编辑', () => emailForm(ctx, data, address, kind), {kind: 'ghost small-button', icon: 'edit'}),
          button('移除', () => remove(kind, address), {kind: 'danger-text small-button'})) : muted('待同步')]),
      emptyText), button(addLabel, () => emailForm(ctx, data, null, kind), {kind: 'primary', icon: 'plus'}));
  };

  let content;
  if (view === 'recipients') content = emailPanel('mail', '邮件收件人', '主人可用的 SMTP 精确地址白名单。', '收件人白名单为空', '新增收件人', 'mailRecipients');
  else if (view === 'senders') content = emailPanel('mail_sender', '邮件发件人', '收件箱自动信任读取与保存附件的精确发件地址白名单。', '发件人白名单为空', '新增发件人', 'mailSenders');
  else if (view === 'matrix') content = permissionMatrix(data);
  else content = panel('QQ 身份', '新增、编辑和移除普通成员。移除只影响名单登记，会话和资料仍保留。', table(
    ['QQ 身份', '源状态', '权限', '到期时间', '运行对照', '操作'], [
      ...data.rows.map(({source: row, aligned: synced}) => [
        div('row-title', h('strong', null, row.qq, ' ', chip(row.role === 'owner' ? '主人' : row.kind === 'group' ? '群登记' : '成员', row.role === 'owner' ? 'rose' : 'neutral')),
          row.note ? h('small', null, row.note) : null),
        active(row), Object.values(row.permissions).filter(v => v === true).length + ' 项', row.expiresAt ? time(row.expiresAt) : '不过期',
        aligned(synced), row.role !== 'owner' && row.kind === 'user' ? div('actions',
          button('编辑', () => memberForm(ctx, data, row), {kind: 'ghost small-button', icon: 'edit', aria: '编辑成员 ' + row.qq}),
          button('移除', () => remove('member', row.qq), {kind: 'danger-text small-button', aria: '移除成员 ' + row.qq})) : muted('受保护'),
      ]),
      ...data.removed.map(row => [mono(row.qq), chip('源已移除', 'amber'), '—', '—', chip('运行仍有登记', 'amber'), muted('待同步')]),
    ]), button('新增成员', () => memberForm(ctx, data), {kind: 'primary', icon: 'plus'}));

  return stack(
    heading('配置 / 访问控制', '身份与白名单', '管理 QQ 成员与邮件收发件人白名单，核对权限和运行状态。', aligned(data.aligned)),
    div('inline version-note', chip('仓库修订 ' + data.sourceRevision), chip('运行修订 ' + (data.runtimeRevision ?? '未知')),
      link('权限契约', 'modules/doc/24', {arrow: true})),
    accessTabs(view), drift, content);
}

const accessTabs = view => tabs([['members', 'QQ 身份'], ['recipients', '邮件收件人'], ['senders', '邮件发件人'], ['managed', '受管名单'], ['matrix', '权限矩阵'], ['audit', '变更记录']],
  view, id => 'access/' + id);

function noteList(items, type, revealed) {
  if (!items.length) return empty(type === 'summary' ? '暂无有效的近期摘要' : '暂无长期记忆', '这里显示现在可被使用的记忆。', 'memory');
  return div('note-list', items.map(item => h('details', {class: 'note-row'},
    h('summary', null, div('note-icon', icon(type === 'summary' ? 'clock' : 'memory')), div('note-main',
      h('strong', null, revealed ? item.text : item.id),
      h('small', null, (item.kind === 'preference' ? '偏好' : item.kind === 'interaction_summary' ? '近期摘要' : '事实') + ' · ' + time(item.updatedAt))),
    icon('down', 'detail-arrow')),
    div('note-detail', h('dl', {class: 'data-pairs'},
      h('dt', null, '记录 ID'), h('dd', null, mono(item.id)),
      h('dt', null, '来源'), h('dd', null, item.source === 'legacy_explicit' ? '历史显式记忆' : '本人私聊'),
      h('dt', null, '建立时间'), h('dd', null, time(item.createdAt)),
      item.expiresAt ? [h('dt', null, '到期时间'), h('dd', null, time(item.expiresAt))] : null)))));
}

export async function memory(ctx) {
  const revealed = ctx.params.get('content') === '1';
  const type = ctx.part === 'summaries' ? 'summaries' : 'facts';
  const data = await ctx.api('/memory' + (revealed ? '?content=1' : ''));
  const page = heading('数据 / 会话连续性', '记忆', '管理台呈现 Kurumi 当下可用的长期事实、偏好和有期限的摘要。',
    data.version ? chip(data.version + ' · 只读', 'rose') : chip('只读'));
  if (!data.available) return stack(page, panel('当前记忆', null, empty('无法读取记忆', data.reason, 'memory')));
  const list = div('');
  const filter = h('input', {type: 'search', placeholder: '筛选记忆内容…', 'aria-label': '筛选记忆内容'});
  const rows = type === 'summaries' ? data.summaryItems : data.factItems;
  const update = () => {
    const q = filter.value.trim().toLowerCase();
    list.replaceChildren(noteList((rows ?? []).filter(item => !q || [item.id, item.text].some(v => v?.toLowerCase().includes(q))), type === 'summaries' ? 'summary' : 'fact', revealed));
  };
  if (revealed) {filter.addEventListener('input', update); update();}
  const to = (key, content) => routeOf('memory/' + key, {content: content ? '1' : null});
  return stack(page, div('metrics metrics-three',
    metric('长期事实与偏好', data.facts, '已保存的有效条目', 'memory', 'rose', to('facts', revealed)),
    metric('有效近期摘要', data.summaries, '默认保留 ' + data.ttl + ' 天', 'clock', 'lavender', to('summaries', revealed)),
    metric('修订', data.revision, '记忆代次 ' + data.generation, 'layers', 'mint', to(type, revealed))),
    tabs([['facts', '长期事实'], ['summaries', '近期摘要']], type, key => to(key, revealed)),
    panel(type === 'facts' ? '长期事实与偏好' : '近期摘要', type === 'facts' ? '与 QQ 原始会话分开保存。' : '只列未到期摘要，' + data.expired + ' 条到期记录不在列表内。',
      revealed ? list : empty('内容已隐藏', '开启后可在这个页面查看记忆内容。离开记忆页面后可再次隐藏。', 'shield'),
      div('actions', revealed ? filter : null, link(revealed ? '隐藏内容' : '显示内容', to(type, !revealed),
        {kind: revealed ? 'ghost' : 'primary', icon: revealed ? 'shield' : 'key'}))),
    banner('记忆操作边界', '记住、更正与遗忘由 Kurumi 的本人私聊工作流处理。这里不提供聊天原文，也不会修改、迁移或重建记忆库。'));
}

const logKeys = {runId: 'Run ID', cronJobId: 'Cron ID', taskId: '任务 ID'};
function detailLog(row, labels, params) {
  const keys = Object.entries(row.correlation);
  const jumps = Object.keys(logKeys).filter(key => row.correlation[key]).map(key =>
    link('跟踪 ' + logKeys[key], routeOf('logs', {
      hours: params.get('hours') ?? 2, [key]: row.correlation[key],
    }), {arrow: true}));
  const el = dialog('链路事件详情', (labels[row.source] ?? row.source) + ' · ' + time(row.at, true),
    h('dl', {class: 'data-pairs'}, [['类型', row.kind], ['严重性', row.severity], ['工具', row.tool], ['状态', row.status],
      ['错误码', row.code], ['级别', row.level], ['用时', row.duration == null ? null : row.duration + ' ms'], ['事件引用', row.ref],
      ...keys].filter(([, value]) => value !== null && value !== undefined).map(([key, value]) =>
      [h('dt', null, key), h('dd', null, mono(value))])),
    jumps.length ? div('action-line', div('actions', jumps)) : null);
  el.querySelectorAll('a').forEach(anchor => anchor.addEventListener('click', () => el.close()));
}

export async function logs(ctx) {
  const param = ctx.params;
  const [sources, data] = await Promise.all([
    ctx.api('/log-sources'),
    ctx.api('/logs?' + param).then(value => ({value}), error => ({error})),
  ]);
  const labels = Object.fromEntries(sources);
  const period = select([['1', '近 1 小时'], ['2', '近 2 小时'], ['6', '近 6 小时'], ['24', '近 24 小时'], ['72', '近 3 天'], ['168', '近 7 天']],
    param.get('hours') ?? '2');
  const focus = select([['', '全部来源'], ...sources], param.get('source') ?? '');
  const severity = select([['', '全部严重性'], ['warn', '警告及以上'], ['error', '仅错误']], param.get('minSeverity') ?? '');
  const view = select([['events', '全部事件'], ['errors', '失败与警告']], param.get('view') ?? 'events');
  const q = h('input', {type: 'search', placeholder: '类型、错误码、关联 ID…', maxlength: '125', value: param.get('q') ?? ''});
  const key = Object.keys(logKeys).find(key => param.has(key));
  const form = h('form', {class: 'filters', onsubmit: event => {
    event.preventDefault();
    ctx.go(routeOf('logs', {hours: period.value, source: focus.value, minSeverity: severity.value, view: view.value, q: q.value.trim(),
      ...(key ? {[key]: param.get(key)} : {})}));
  }}, field('时间范围', period), field('来源', focus), field('严重性', severity), field('视图', view), field('检索元数据', q),
    button('查找', undefined, {submit: true, kind: 'primary', icon: 'search'}));
  let results;
  if (data.error) results = panel('查询结果', null,
    empty('无法加载日志', data.error.message, 'warning'),
    button('重试', ctx.reload, {icon: 'refresh'}));
  else {
    const value = data.value, offset = Number(param.get('offset') ?? 0);
    const rows = value.entries.map(row => [
      h('time', {datetime: row.at}, time(row.at, true)), chip(labels[row.source] ?? row.source),
      div('row-title', mono(row.kind), row.tool || row.code ? h('small', null, [row.tool, row.code].filter(Boolean).join(' · ')) : null),
      eventState(row.status ?? row.level), button('详情', () => detailLog(row, labels, param), {kind: 'ghost small-button', icon: 'chevron'}),
    ]);
    const page = next => routeOf('logs', {...Object.fromEntries(param), to: value.to, offset: next});
    results = panel('链路事件', '技术元数据 · 北京时间', stack(
      value.scanLimited ? banner('命中范围受限', '关键词扫描最多取此时间窗内最新的 1,500 条错误。', 'warning') : null,
      table(['时间', '来源', '事件', '状态', '详情'], rows, '所选范围没有匹配的日志'),
      div('table-footer', h('span', {class: 'muted small'}, value.entries.length
        ? '显示 ' + (offset + 1) + '–' + (offset + value.entries.length) + ' / ' + value.count + ' 条' : '共 ' + value.count + ' 条'),
      div('actions', offset > 0 ? link('上一页', page(Math.max(0, offset - 45))) : null,
        value.next !== null && value.next <= 20000 ? link('下一页', page(value.next), {arrow: true}) : null)),
      value.sourceStatus.length ? h('details', {class: 'sources'}, h('summary', null, '查看来源读取情况'),
        div('tag-wall', value.sourceStatus.map(s => chip((labels[s.source] ?? s.source) + (s.partial || s.unavailable
          ? ' · ' + (s.available ? '部分可读' : '缺少或不可用') : ' · 可读'), s.partial || s.unavailable ? 'amber' : 'green')))) : null),
    chip(value.count + ' 条', 'rose'));
  }
  return stack(heading('运维 / 可观测性', '链路日志', '筛选宿主、QQ 投递、业务与任务记录，按关联 ID 追踪异常。'),
    panel('筛选范围', '不展示消息正文、工具输入输出或凭据。', stack(form,
      key ? div('inline', chip(logKeys[key] + ' · ' + param.get(key), 'blue'),
        link('清除关联筛选', routeOf('logs', {hours: period.value, source: focus.value, view: view.value, q: q.value}))) : null)),
    results);
}

const taskViews = [['cron', '定时任务'], ['runs', '宿主运行'], ['reminders', '个人提醒'],
  ['mail', '邮件草稿'], ['papers', '论文翻译'], ['documents', '受管文件']];
const taskConfig = {
  cron: ['OpenClaw 调度', '筛查最近一次执行结果和下次执行时间。从 Cron ID 进入关联日志。'],
  runs: ['宿主任务记录', '包括宿主已记录的后台任务和 Cron 运行。投递与执行分别显示。'],
  reminders: ['一次性提醒', '按排期查看提醒状态与失败码。'],
  mail: ['邮件草稿', '查看草稿生命周期。正文、附件和 SMTP 响应不在此展示。'],
  papers: ['论文翻译任务', '查看最近更新的任务、投递状态和关联链路。'],
  documents: ['受管文件索引', '查看 PDF 与其他受管文档的元数据编号。'],
};

function taskTable(data, kind) {
  const logLink = (key, value) => value ? link('查日志', routeOf('logs', {hours: 168, [key]: value}), {arrow: true}) : muted('无关联 ID');
  if (kind === 'cron') return table(['任务 / ID', '启停', '上次结果', '上次 / 下次（北京）', '链路'], data.map(r => [
    div('row-title', h('strong', null, r.name ?? r.type ?? '定时任务'), h('small', null, r.id)), toggle(r.enabled),
    div('tag-wall', eventState(r.status), r.delivery ? eventState(r.delivery) : null),
    div('row-title', h('small', null, '上次 ', time(r.last)), h('small', null, '下次 ', time(r.next))), logLink('cronJobId', r.id),
  ]));
  if (kind === 'runs') return table(['任务 / 类型', 'Agent', '执行状态', '投递状态', '开始记录', '链路'], data.map(r => [
    div('row-title', mono(r.id), h('small', null, [r.type, r.kind].filter(Boolean).join(' · '))), mono(r.agent),
    eventState(r.status), eventState(r.delivery), time(r.created), logLink('runId', r.runId),
  ]));
  if (kind === 'reminders') return table(['提醒 ID', '状态', '执行计划', '失败码'], data.map(r => [
    mono(r.id), eventState(r.status), time(r.scheduled), mono(r.code),
  ]));
  if (kind === 'mail') return table(['草稿 ID', '状态', '创建时间', '发送时间'], data.map(r => [
    mono(r.id), eventState(r.status), time(r.created), time(r.sent),
  ]));
  if (kind === 'papers') return table(['任务 / 文档', '翻译状态', '投递状态', '最后更新', '链路'], data.map(r => [
    div('row-title', mono(r.id), r.document ? h('small', null, r.document) : null),
    eventState(r.status), eventState(r.delivery), time(r.updated), logLink('taskId', r.id),
  ]));
  return table(['文档 ID', '类型'], data.map(r => [mono(r.id), chip(r.type)]));
}

export async function tasks(ctx) {
  const key = Object.hasOwn(taskConfig, ctx.part) ? ctx.part : 'cron';
  const data = await ctx.api('/ops/' + key);
  const [title, description] = taskConfig[key];
  return stack(heading('运维 / 异步状态', '任务与调度', '查看 OpenClaw 调度、宿主运行和各领域的任务账本。'),
    tabs(taskViews, key, id => 'tasks/' + id),
    panel(title, description, data.available ? taskTable(data.rows, key) : empty('此数据源暂不可用',
      data.reason === 'not_configured' ? '运行配置没有登记对应目录。' : '没有可读取的账本，或账本结构与当前版本不一致。'),
      data.available ? chip(data.total + ' 条' + (data.total > data.rows.length ? ' · 显示 ' + data.rows.length : ''), 'rose') : null),
    banner('只读视图', '列表来自已存在的任务和投递记录。不会触发、取消、重跑任务或发送消息。'));
}

function docRow(doc) {
  const tone = doc.status === '已完成' ? 'green' : doc.status === '开发中' ? 'amber' : 'blue';
  return h('a', {class: 'doc-row', href: '#modules/doc/' + doc.id}, div('doc-id', String(doc.id).padStart(2, '0')),
    div('', h('strong', null, doc.title), h('small', null, doc.scope || '项目文档')), chip(doc.status, tone), icon('chevron'));
}

export async function modules(ctx) {
  if (ctx.part.startsWith('doc/')) {
    const data = await ctx.api('/docs/' + ctx.part.slice(4));
    return stack(link('返回项目地图', 'modules', {kind: 'ghost back-link'}), heading('项目文档 / ' + data.id, data.title, null, chip(data.status, 'rose')),
      panel('仓库文档', data.file, markdown(data.text), null, 'document-panel'));
  }
  const data = await ctx.api('/inventory');
  const groupRows = data.tree.flatMap(group => group.rows);
  const listMode = ctx.part === 'docs';
  const unfinished = data.docs.filter(doc => ['需求', '开发中'].includes(doc.status)).length;
  const selected = groupRows.find(row => row.key === ctx.part) ?? groupRows.find(row => row.key === 'host') ?? groupRows[0];
  const detail = selected ? panel(selected.label, '配置及运行接入情况', stack(
    selected.plugins.length ? table(['插件', '仓库声明', '运行声明'], selected.plugins.map(id => {
      const pl = data.plugins.find(p => p.id === id);
      return [mono(id), sourceState(pl?.source), sourceState(pl?.runtime)];
    })) : p('这个模块没有专用插件入口，详见对应说明。', 'muted small'),
    selected.documents.length ? div('doc-list', data.docs.filter(doc => selected.documents.includes(doc.id)).map(docRow)) : null,
    selected.page ? link('进入对应页面', selected.page, {kind: 'secondary', arrow: true}) : null), sourceState(selected.state)) : empty('没有读取到模块');
  const tree = panel('模块导航', '按产品职责查看', div('module-tree', data.tree.map(group =>
    h('details', {open: true}, h('summary', null, icon('down'), group.name),
      group.rows.map(row => h('a', {href: '#modules/' + row.key, class: row.key === selected?.key ? 'is-current' : ''},
        h('span', null, row.label), h('i', {class: 'tree-status ' + row.state, title: sourceLabels[row.state]?.[0]})))))));
  return stack(heading('系统 / 功能地图', '项目地图', '从角色、个人业务到宿主与外部服务，浏览整个项目的组成和对应文档。',
    div('tag-wall', chip(data.docs.length + ' 份编号文档', 'rose'), chip(unfinished + ' 项未完成', 'amber'))),
    tabs([['tree', '模块树'], ['docs', '文档索引']], listMode ? 'docs' : 'tree', key => key === 'tree' ? 'modules' : 'modules/docs'),
    listMode ? panel('编号文档', '从当前仓库读取标题与状态。', div('doc-list', data.docs.map(docRow)))
      : div('map-grid', tree, detail));
}

function systemList(data) {
  return div('endpoint-grid', data.services.map(s => div('endpoint',
    div('endpoint-head', div('service-symbol', icon(serviceIcons[s.id])), serviceChip(s, data.qq)),
    h('h3', null, s.name), p(s.detail, 'small muted'),
    div('endpoint-meta', mono(s.port ? '127.0.0.1:' + s.port : '端口未读取'), s.wsPort ? chip('WS ' + s.wsPort) : null),
    div('endpoint-foot', h('small', null, s.systemd.loaded ? 'systemd · ' + (s.systemd.active ?? '未知') : 'systemd 未确认'),
      s.url ? h('a', {href: s.url, class: 'mini-link', rel: 'noopener noreferrer', target: '_blank'}, '打开 ', icon('external')) : null))));
}

function pluginTable(data) {
  const container = div('');
  const search = h('input', {type: 'search', placeholder: '搜索插件…', 'aria-label': '搜索插件'});
  const show = () => {
    const q = search.value.trim().toLowerCase();
    container.replaceChildren(table(['插件 ID', '维护方', '仓库声明', '运行配置'], data.plugins.filter(pl => pl.id.toLowerCase().includes(q)).map(pl => [
      mono(pl.id), pl.origin, sourceState(pl.source), sourceState(pl.runtime),
    ])));
  };
  search.addEventListener('input', show); show();
  return panel('插件清单', '运行配置列是宿主配置声明，单个插件的加载结果请到链路日志检查。', container, search);
}

function agentTable(data) {
  return panel('运行 Agent', '工具列显示该 Agent 的配置值。宿主授权与业务权限会进一步限制执行。', data.agents.length ?
    div('agent-list', data.agents.map(agent => h('details', null, h('summary', null, div('', mono(agent.id),
      h('small', null, agent.model ?? '模型未声明')), chip(agent.role, 'rose'), icon('down', 'detail-arrow')),
      div('agent-policy', [['allow', '允许列表'], ['alsoAllow', '附加允许'], ['deny', '禁用列表']].map(([key, title]) =>
        div('', h('h3', null, title), agent[key].length ? div('tag-wall', agent[key].map(v => mono(v))) : p('未声明', 'small muted')))))))
    : empty('运行 Agent 未读取'));
}

export async function system(ctx) {
  const current = ['services', 'plugins', 'agents'].includes(ctx.part) ? ctx.part : 'services';
  const [data, svc] = await Promise.all([ctx.api('/inventory'), current === 'services' ? ctx.api('/services') : Promise.resolve(null)]);
  return stack(heading('运维 / 主机与配置', '运行配置', '核对本机端口、插件、模型和 Agent 的配置状态。'),
    tabs([['services', '本机服务'], ['plugins', '已知插件'], ['agents', 'Agent 与工具']], current, key => 'system/' + key),
    current === 'agents' ? agentTable(data) : current === 'plugins' ? pluginTable(data) : stack(
      panel('服务状态', '探测时间 ' + time(svc.at, true) + ' · 北京时间。端口可达表示本机 TCP 连接成功。', systemList(svc)),
      panel('运行摘要', '从 OpenClaw 运行配置中读取明确登记的设置。', div('summary-grid',
        ...[['固定内核版本', data.release], ['主模型', data.model], ['网页搜索', data.integrations.searchProvider],
          ['提醒列表来源', data.integrations.listSource], ['QQ 私聊频道', toggle(data.integrations.qq)], ['P2 连续性', toggle(data.integrations.memory)],
          ['验收入口', toggle(data.integrations.testIngress)], ['Code Mode', toggle(data.integrations.codeMode)]].map(([label, val]) =>
          div('', h('small', null, label), typeof val === 'string' || val == null ? mono(val) : val))), link('模型与渠道', 'models', {arrow: true})),
      banner('配置生效', '仓库配置与运行文件各有用途。管理台的保存动作只改源文件，配置同步、重启和备份恢复由 Fusion 的运维入口执行。')));
}

const gitSubject = subject => !subject ? '（无提交信息）'
  : subject.length > 46 ? subject.slice(0, 45) + '…' : subject;

function gitCounts(data) {
  const c = data.counts;
  return div('summary-grid',
    ...[['当前检出', data.current.detached ? 'detached' : data.current.branch ?? '—', data.current.head],
      ['本地分支', c.branches], ['工作树', c.worktrees], ['detached 工作树', c.detachedWorktrees],
      ['有改动工作树', c.dirtyWorktrees], ['未合入分支', c.unmergedBranches],
      ['可回收工作树', c.recoverableWorktrees], ['基准分支', data.root.base, data.root.label],
    ].map(([label, value, detail]) => div('', h('small', null, label), h('strong', null, String(value)),
      detail ? muted(detail) : null)));
}

function gitWorktreeState(worktree) {
  const tags = [];
  if (worktree.main) tags.push(chip('主仓', 'rose'));
  if (worktree.missing) tags.push(chip('目录不存在', 'red'));
  else if (worktree.prunable) tags.push(chip('prunable', 'red'));
  if (worktree.locked) tags.push(chip('locked', 'amber'));
  if (worktree.merged === false) tags.push(chip('未合入 +' + (worktree.ahead ?? '?'), 'amber'));
  if (worktree.recoverable) tags.push(chip('可回收', 'green'));
  return tags.length ? div('tag-wall', tags) : muted('—');
}

function gitWorktreeTable(data) {
  return table(['工作树', '检出', 'HEAD', '最近提交', '未提交', '状态'], data.worktrees.map(worktree => [
    div('row-title', h('strong', null, worktree.label ?? '—'),
      h('small', null, worktree.main ? '主仓库' : worktree.missing ? '检出目录已不存在' : '工作树')),
    worktree.branch ? mono(worktree.branch) : chip('detached', 'amber'),
    mono(worktree.head ?? '—'),
    div('row-title', h('small', null, worktree.commit ? time(worktree.commit.at) : '无法读取'),
      h('small', null, gitSubject(worktree.commit?.subject))),
    worktree.dirty === null ? muted('—') : worktree.dirty ? chip(worktree.dirty + ' 个改动', 'amber') : chip('干净', 'green'),
    gitWorktreeState(worktree),
  ]));
}

function gitBranchTable(data) {
  return table(['分支', 'HEAD', '相对 ' + data.root.base, '最后提交', '检出位置'], data.branches.map(branch => [
    div('row-title', h('strong', null, branch.name), branch.current ? chip('当前', 'rose') : null),
    mono(branch.head ?? '—'),
    div('tag-wall', branch.merged === true ? chip('已合入', 'green')
      : branch.merged === false ? chip('未合入 +' + (branch.ahead ?? '?'), 'amber') : muted('未知'),
      branch.behind > 0 ? muted('落后 ' + branch.behind) : null),
    div('row-title', h('small', null, branch.at ? time(branch.at) : '—'),
      h('small', null, gitSubject(branch.subject))),
    branch.worktreeLabel ? mono(branch.worktreeLabel) : muted('无检出'),
  ]));
}

export async function git(ctx) {
  const data = await ctx.api('/git');
  const head = heading('运维 / 版本控制', 'Git 工作树与分支',
    '查看主仓库的工作树、本地分支、未合入提交和未提交改动。');
  if (!data.available) {
    return stack(head, panel('Git 仓库', '当前源码目录无法读取 Git 状态。', empty('无法读取 Git 状态',
      data.reason === 'git_unavailable' ? '本机没有可用的 git 命令。' : '源码目录不是 Git 仓库，或 git 无法在该目录运行。', 'warning')));
  }
  return stack(head,
    banner('只读视图', '页面只执行 git 查询：不会创建工作树、切换或删除分支，也不修改仓库。“可回收”只表示干净且已合入基准分支，是否删除仍由你在终端决定。'),
    panel('仓库摘要', data.root.label + ' · 基准分支 ' + data.root.base + ' · 读取于 ' + time(data.generatedAt, true), gitCounts(data)),
    panel('工作树', '实时来自 git worktree list。detached 表示 HEAD 直接指向某个提交，不占分支名。' +
      (data.counts.missingWorktrees ? ' 有检出目录已不存在，可在终端运行 git worktree prune。' : ''), gitWorktreeTable(data)),
    panel('本地分支', '来自 refs/heads；检出位置为空表示该分支当前没有工作树。', gitBranchTable(data)));
}

const envStateMap = {
  set: ['已配置', 'green'],
  empty: ['空值', 'amber'],
  missing: ['缺失', 'red'],
  partial: ['部分配置', 'amber'],
  none: ['无需密钥', 'neutral'],
  unconfigured: ['未绑定 Key', 'neutral'],
  unknown: ['未核对', 'amber'],
};
const envStateChip = state => chip(...(envStateMap[state] ?? envStateMap.unknown));
const bindingCatLabel = {agent: 'Agent', background: '后台任务', voice: '语音/音频', translation: '论文翻译'};

function fmtTokens(value) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1) + 'M';
  if (value >= 1_000) return Math.round(value / 1_000) + 'K';
  return String(value);
}

function keyJump(key, state) {
  if (!key) return muted('无需密钥');
  const tone = state === 'set' ? 'green' : state === 'missing' ? 'red' : state === 'empty' ? 'amber' : 'neutral';
  return h('a', {href: '#' + routeOf('models/env', {focus: key}), class: 'key-pill ' + tone, title: '点击反查此环境变量'},
    icon('key'), mono(key));
}

function providerJump(providerId) {
  if (!providerId) return muted('—');
  return h('a', {href: '#' + routeOf('models/providers', {focus: providerId}), class: 'mini-link', title: '查看渠道详情与反向引用'},
    mono(providerId), icon('chevron'));
}

function chatChainCards(data) {
  if (!data.chatChain.length) return empty('未配置主对话模型链');
  return div('chain-grid', data.chatChain.map(item => div('chain-card' + (item.slot === 'primary' ? ' is-primary' : ''),
    div('chain-head',
      chip(item.label, item.slot === 'primary' ? 'rose' : 'blue'),
      item.aligned === false ? chip('待同步', 'amber') : envStateChip(item.envState)),
    h('h3', {class: 'chain-ref'}, mono(item.modelRef)),
    item.providerName ? p(item.providerName, 'small muted') : null,
    h('dl', {class: 'data-pairs chain-meta'},
      h('dt', null, '渠道'), h('dd', null, providerJump(item.providerId)),
      h('dt', null, '接口'), h('dd', null, mono(item.baseUrl ?? '未声明')),
      h('dt', null, '协议'), h('dd', null, mono(item.api ?? '—')),
      h('dt', null, '推理/思考'), h('dd', null,
        item.thinking ? chip('thinking: ' + item.thinking, 'rose')
          : item.reasoning === true ? chip('reasoning', 'blue')
            : item.reasoning === false ? chip('非推理') : muted('—')),
      h('dt', null, '上下文'), h('dd', null,
        mono(fmtTokens(item.contextWindow) + (item.maxTokens ? ' / 输出 ' + fmtTokens(item.maxTokens) : ''))),
      h('dt', null, '密钥'), h('dd', null, keyJump(item.envKey, item.envState))))));
}

function bindingsPanel(data) {
  const container = div('');
  const search = h('input', {type: 'search', placeholder: '筛选模块、模型或 Key…', 'aria-label': '筛选业务绑定'});
  let category = 'all';
  const catOptions = [['all', '全部'], ['agent', 'Agent'], ['background', '后台任务'], ['voice', '语音/音频'], ['translation', '论文翻译']];
  const bar = div('filter-pills');
  const show = () => {
    const q = search.value.trim().toLowerCase();
    const rows = data.bindings.filter(item => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return [item.label, item.modelRef, item.providerId, item.baseUrl, item.detail, item.configPath, ...(item.envKeys ?? [])]
        .filter(Boolean).join(' ').toLowerCase().includes(q);
    });
    container.replaceChildren(table(['业务模块', '状态', '绑定模型 / 路径', '渠道与协议', '关联 Key', '说明'], rows.map(item => [
      div('row-title', h('strong', null, item.label), h('small', null, bindingCatLabel[item.category] ?? item.category)),
      div('tag-wall',
        item.enabled === true ? chip('启用', 'green') : item.enabled === false ? chip('未启用') : chip('只读'),
        item.aligned === false ? chip('待同步', 'amber') : null),
      div('row-title', mono(item.modelRef ?? '—'), h('small', null, item.configPath)),
      div('row-title',
        item.providerId && data.providers.some(pr => pr.id === item.providerId) ? providerJump(item.providerId) : mono(item.providerId ?? '—'),
        h('small', null, (item.api ? item.api + ' · ' : '') + (item.baseUrl ?? '—'))),
      item.envKeys?.length
        ? div('tag-wall', item.envKeys.map(k => (item.category === 'translation' ? mono(k) : keyJump(k, item.envState))), envStateChip(item.envState))
        : envStateChip(item.envState),
      div('row-title', h('small', null, item.detail ?? item.enabledNote ?? '—')),
    ]), '没有匹配的业务绑定'));
  };
  for (const [id, label] of catOptions) {
    const btn = button(label, () => {
      category = id;
      for (const node of bar.children) node.classList.toggle('is-active', node.dataset.cat === id);
      show();
    }, {kind: 'small-button filter-pill' + (id === category ? ' is-active' : '')});
    btn.dataset.cat = id;
    bar.append(btn);
  }
  search.addEventListener('input', show);
  show();
  return panel('业务模块模型绑定', '除主对话链之外，各子代理、后台任务、语音与翻译模块当前绑定的模型及配置位置。',
    stack(div('action-line', bar, search), container));
}

function providersView(data, focus) {
  const container = div('agent-list');
  const search = h('input', {type: 'search', placeholder: '搜索渠道 ID、URL、模型或引用功能…', 'aria-label': '搜索渠道'});
  const show = () => {
    const q = search.value.trim().toLowerCase();
    const list = data.providers.filter(pr => !q || [
      pr.id, pr.baseUrl, pr.api, pr.envKey,
      ...pr.models.flatMap(m => [m.id, m.name]),
      ...pr.usedBy.map(u => u.label),
    ].filter(Boolean).join(' ').toLowerCase().includes(q));
    if (!list.length) {
      container.replaceChildren(empty('没有匹配的渠道 Provider'));
      return;
    }
    container.replaceChildren(...list.map((pr, idx) => {
      const focused = focus && pr.id === focus;
      return h('details', {open: focused || (!focus && idx < 3), class: focused ? 'is-focused' : null},
        h('summary', null,
          div('',
            div('inline', mono(pr.id),
              pr.inChatChain ? chip('主对话链', 'rose') : chip('未入主链'),
              pr.usedBy.length ? chip('被 ' + pr.usedBy.length + ' 处引用', 'blue') : chip('暂无功能引用', 'amber'),
              envStateChip(pr.envState)),
            h('small', null, (pr.baseUrl ?? '未声明地址') + (pr.api ? ' · ' + pr.api : ''))),
          icon('down', 'detail-arrow')),
        div('agent-policy provider-detail',
          div('summary-grid provider-meta-grid',
            div('', h('small', null, '接口地址'), mono(pr.baseUrl ?? '—')),
            div('', h('small', null, '通信协议'), mono(pr.api ?? '—')),
            div('', h('small', null, '绑定环境变量 Key'), keyJump(pr.envKey, pr.envState)),
            div('', h('small', null, '配置声明'), div('tag-wall',
              pr.sourceDeclared ? chip('仓库已声明', 'green') : chip('仓库未声明', 'amber'),
              pr.runtimeDeclared ? chip('运行态已声明', 'green') : chip('运行态未声明', 'amber')))),
          div('', h('h3', null, '反向引用（修改此渠道会影响的功能）'),
            pr.usedBy.length
              ? div('tag-wall', pr.usedBy.map(u => chip(u.label + (u.enabled === false ? ' · 未启用' : ''), u.enabled === false ? 'neutral' : 'rose')))
              : p('当前没有任何对话槽位或后台模块引用此 Provider（例如仅保留凭据给 TTS 或备用）。', 'small muted')),
          div('', h('h3', null, '已声明模型'),
            table(['模型 ID', '展示名', '思考 / 推理', '输入模态', '上下文 / 输出'], pr.models.map(m => [
              mono(m.id), m.name ?? '—',
              div('tag-wall',
                m.thinking ? chip('thinking: ' + m.thinking, 'rose') : null,
                m.reasoning === true ? chip('reasoning', 'blue') : m.reasoning === false ? chip('非推理') : null,
                m.supportedReasoningEfforts ? muted('支持: ' + m.supportedReasoningEfforts.join('/')) : null),
              m.input.length ? m.input.join(', ') : '—',
              mono(fmtTokens(m.contextWindow) + ' / ' + fmtTokens(m.maxTokens)),
            ]), '该渠道未声明模型'))));
    }));
  };
  search.addEventListener('input', show);
  show();
  return stack(
    focus ? banner('已定位渠道：' + focus, '已展开该渠道的完整反向引用与模型列表。点击上方导航或清空筛选可查看全部渠道。') : null,
    panel('渠道 Provider 清单（' + data.providers.length + '）',
      '来自 config/runtime.config.json 的 models.providers，点击可展开查看模型与反向引用。', container, search));
}

function voiceAndPapersView(data) {
  const v = data.voice;
  const voiceSummary = panel('QQ 语音合成与音频配置', '来自 channels.kurumi-qq.voice 与 kurumi-media 配置。',
    div('summary-grid',
      ...[
        ['默认音色', mono(v.defaultVoice ?? '未配置')],
        ['运行态对齐', aligned(v.aligned)],
        ['每日条数 / 字数上限', mono((v.dailyLimit ?? '—') + ' 条 / ' + (v.maxTextChars ?? '—') + ' 字')],
        ['TTS 自动回退', chip('无自动回退 · 需显式指定', 'amber')],
        ['B 站本地 ASR', mono(v.asrModelPath ?? '未配置')],
        ['已禁用内置语音技能', v.disabledSkills.length ? div('tag-wall', v.disabledSkills.map(s => mono(s))) : muted('无')],
      ].map(([label, content]) => div('', h('small', null, label), content))));

  const ttsPanels = v.providers.length
    ? div('dashboard-grid voice-grid', v.providers.map(vp => panel(
      vp.name + ' TTS (' + vp.id + ')',
      vp.endpoint ?? '',
      stack(
        div('tag-wall',
          chip('输出 .' + vp.format, 'blue'),
          vp.supportsRate ? chip('支持语速 rate', 'green') : chip('不支持语速', 'neutral'),
          vp.envKey ? keyJump(vp.envKey, vp.envState) : chip('无需 API Key', 'green'),
          vp.envKey ? envStateChip(vp.envState) : null),
        table(['音色 ID', '名称', '风格标签', '默认'], vp.voices.map(item => [
          mono(item.id), item.name, item.tag ?? '—', item.isDefault ? chip('默认音色', 'rose') : muted('—'),
        ]))))))
    : panel('TTS 引擎目录', '未能加载 chatbot/packages/voice-tts 注册表。', empty('未读取到 TTS 音色列表'));

  const pData = data.papers;
  const papersPanel = panel('论文 PDF 翻译渠道（profiles.json）',
    '使用独立凭据文件 ' + (pData.credentialsFile ?? 'paper-credentials.json') + '，不参与主对话回退链。',
    pData.available ? stack(
      div('tag-wall',
        chip('付费翻译：' + (pData.liveTranslationEnabled ? '已开启' : '未开启'), pData.liveTranslationEnabled ? 'green' : 'neutral'),
        chip('默认厂商：' + (pData.defaultProvider ?? '—'), 'rose'),
        chip(pData.credentialsFileExists ? '凭据文件存在' : '凭据文件缺失', pData.credentialsFileExists ? 'green' : 'amber')),
      table(['厂商 / 渠道', '接口与协议', '默认模型与强度', '登记模型', '凭据键状态（仅键名）'], pData.providers.map(pr => [
        div('row-title', h('strong', null, pr.provider), h('small', null, pr.channel)),
        div('row-title', mono(pr.baseUrl ?? '—'), h('small', null, pr.protocol)),
        div('row-title', mono(pr.defaultModel), h('small', null, '默认强度 ' + pr.defaultEffort)),
        div('tag-wall', pr.models.map(m => mono(m.id + ' (' + m.efforts.join('/') + ')'))),
        div('tag-wall', pr.credentialIds.map(c => div('inline', mono(c.id), envStateChip(c.state)))),
      ]))) : empty('未读取到论文翻译配置文件'));

  return stack(voiceSummary, ttsPanels, papersPanel);
}

function envAndProxyView(data, focus) {
  const net = data.network;
  const upperHttp = net.proxies.find(p => p.key === 'HTTP_PROXY')?.displayValue ?? null;
  const lowerHttp = net.proxies.find(p => p.key === 'http_proxy')?.displayValue ?? null;
  const proxyMismatch = upperHttp !== lowerHttp;

  const netPanel = panel('网络代理与联网配置', '代理地址已自动剥离认证凭据段；仅展示主机与端口。',
    stack(
      proxyMismatch ? banner('大小写代理变量不一致', 'HTTP_PROXY 与 http_proxy 的解析地址不同，建议排查是否遗留旧值。', 'warning') : null,
      div('summary-grid',
        ...[
          ['HTTP_PROXY', mono(upperHttp ?? '未配置')],
          ['HTTPS_PROXY', mono(net.proxies.find(p => p.key === 'HTTPS_PROXY')?.displayValue ?? '未配置')],
          ['NO_PROXY', mono(net.proxies.find(p => p.key === 'NO_PROXY')?.displayValue ?? '未配置')],
          ['Gateway 监听', mono((net.gateway.bind ?? '—') + ':' + (net.gateway.port ?? '—') + ' (' + (net.gateway.authMode ?? '—') + ')')],
          ['网页搜索 (web_search)', div('tag-wall', toggle(net.webSearch.enabled), mono(net.webSearch.provider ?? '—'),
            net.webSearch.envKey ? envStateChip(net.webSearch.envState) : null)],
          ['网页抓取 (web_fetch)', div('tag-wall', toggle(net.webFetch.enabled),
            chip('代理 ' + (net.webFetch.useTrustedEnvProxy ? '开' : '关'), net.webFetch.useTrustedEnvProxy ? 'green' : 'neutral'))],
          ['论文 PDF 获取模式', mono(net.papersPublicPdfFetchMode ?? '—')],
          ['抓取字数上限', mono(net.webFetch.maxChars ? String(net.webFetch.maxChars) : '—')],
        ].map(([label, val]) => div('', h('small', null, label), val)))));

  const container = div('');
  const search = h('input', {type: 'search', value: focus ?? '', placeholder: '搜索 Key 名或关联功能（如 记忆整理 / Fallback）…', 'aria-label': '搜索环境变量'});
  let filter = 'all';
  const filterOptions = [
    ['all', '全部 (' + data.env.keys.length + ')'],
    ['model', '模型与语音'],
    ['business', '网关与业务'],
    ['proxy', '网络代理'],
    ['missing', '缺失 (' + data.summary.envMissingCount + ')'],
    ['orphan', '未引用 (' + data.summary.envOrphanCount + ')'],
  ];
  const bar = div('filter-pills');
  const show = () => {
    const q = search.value.trim().toLowerCase();
    const rows = data.env.keys.filter(item => {
      if (filter === 'missing' && item.state !== 'missing') return false;
      else if (filter === 'orphan' && !item.orphan) return false;
      else if (!['all', 'missing', 'orphan'].includes(filter) && item.group !== filter) return false;
      if (!q) return true;
      return [item.key, item.groupLabel, item.displayValue, item.valueNote, ...item.usedBy.map(u => u.label)]
        .filter(Boolean).join(' ').toLowerCase().includes(q);
    });
    if (!rows.length) {
      container.replaceChildren(empty('没有匹配的环境变量 Key'));
      return;
    }
    const tbl = table(['环境变量 Key', '分类', '配置状态', '脱敏值 / 说明', '关联功能（反向引用）'], rows.map(item => [
      div('inline', icon(item.sensitive ? 'key' : 'link'), mono(item.key)),
      chip(item.groupLabel),
      div('tag-wall', envStateChip(item.state), item.orphan ? chip('未引用', 'amber') : null),
      item.sensitive
        ? muted(item.valueNote ?? '凭据已隐藏')
        : div('row-title', mono(item.displayValue ?? '—'), item.hasAuth ? h('small', null, '含认证信息已脱敏') : null),
      item.usedBy.length
        ? div('tag-wall', item.usedBy.map(u => chip(u.label + (u.enabled === false ? ' · 未启用' : ''), u.enabled === false ? 'neutral' : 'blue')))
        : muted('无配置引用（可核对是否遗留旧 Key）'),
    ]));
    if (focus) {
      const idx = rows.findIndex(r => r.key === focus);
      if (idx >= 0) tbl.querySelectorAll('tbody tr')[idx]?.classList.add('is-focused-row');
    }
    container.replaceChildren(tbl);
  };
  for (const [id, label] of filterOptions) {
    const btn = button(label, () => {
      filter = id;
      for (const node of bar.children) node.classList.toggle('is-active', node.dataset.filter === id);
      show();
    }, {kind: 'small-button filter-pill' + (id === filter ? ' is-active' : '')});
    btn.dataset.filter = id;
    bar.append(btn);
  }
  search.addEventListener('input', show);
  show();

  const envPanel = panel('runtime-env.json 键值与反向引用矩阵',
    data.env.available
      ? '单点按渠道/账号存放密钥；点击筛选或搜索功能名可立即定位受影响的 Key。'
      : '未能读取运行目录下的 runtime-env.json，仅列出配置引用的 Key 名称。',
    stack(div('action-line', bar, search), container));

  return stack(
    banner('凭据脱敏保护', '所有 API Key、网关 Token、邮箱账号与授权码均在服务端屏蔽，浏览器仅接收键名、配置状态与反向引用关系。'),
    netPanel,
    envPanel);
}

export async function models(ctx) {
  const data = await ctx.api('/models');
  const current = ['overview', 'providers', 'voice', 'env'].includes(ctx.part) ? ctx.part : 'overview';
  const focus = ctx.params.get('focus') ?? '';
  const badges = div('tag-wall',
    aligned(data.aligned),
    data.summary.envMissingCount > 0 ? chip('缺失 ' + data.summary.envMissingCount + ' 项 Key', 'red') : chip('引用 Key 均已配置', 'green'),
    data.summary.envOrphanCount > 0 ? chip(data.summary.envOrphanCount + ' 项未引用 Key', 'amber') : null);

  const driftBanner = data.drift.length
    ? banner('仓库与运行态存在 ' + data.drift.length + ' 项配置差异（待同步）',
      data.drift.map(d => `${d.label}：仓库=${d.source ?? '无'} / 运行=${d.runtime ?? '无'}`).join('；'), 'warning')
    : null;

  const summaryBar = div('metrics',
    metric('主对话模型链', '1 + ' + data.summary.fallbackCount, data.summary.primaryModel ?? '未配置主力', 'models', 'rose', 'models/overview'),
    metric('渠道 Provider', data.summary.usedProviderCount + ' / ' + data.summary.providerCount, '已使用 / 总声明渠道', 'layers', 'lavender', 'models/providers'),
    metric('语音合成默认', data.voice.defaultVoice ? data.voice.defaultVoice.split('/')[0] : '未配置',
      (data.voice.defaultVoice ?? '未配置') + ' · ' + data.voice.providers.length + ' 个引擎', 'soul', 'ochre', 'models/voice'),
    metric('运行环境 Key', String(data.summary.envTotal),
      '缺失 ' + data.summary.envMissingCount + ' · 未引用 ' + data.summary.envOrphanCount, 'key', 'mint', 'models/env'));

  let body;
  if (current === 'providers') body = providersView(data, focus);
  else if (current === 'voice') body = voiceAndPapersView(data);
  else if (current === 'env') body = envAndProxyView(data, focus);
  else body = stack(
    panel('主对话模型链（1 主力 + ' + data.summary.fallbackCount + ' Fallback）',
      '点击任意渠道名或 Key 标签可跳转反查全部受影响模块。', chatChainCards(data)),
    bindingsPanel(data));

  return stack(
    heading('运维 / 模型与凭据', '模型与渠道',
      '总览主力/Fallback 模型链、各业务模块绑定、语音合成引擎、渠道 Provider 与 runtime-env 密钥/代理反查（纯只读）。', badges),
    driftBanner,
    summaryBar,
    tabs([
      ['overview', '模型链与业务绑定'],
      ['providers', '渠道反查 (' + data.summary.providerCount + ')'],
      ['voice', '语音与论文翻译'],
      ['env', '密钥与代理 (' + data.env.keys.length + ')'],
    ], current, key => 'models/' + key),
    body,
    div('page-note', icon('clock'), '读取时间 ', time(data.generatedAt, true), ' · 终端核对：node scripts/fusion/model-map.mjs'));
}
