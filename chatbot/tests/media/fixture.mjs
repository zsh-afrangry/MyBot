export const videoId = 'BV1VpyWzDEZw';
export const visualId = 'BV1ms411Q7vw';
export const restrictedId = 'BV1d8pU6xEZX';
export const shortUrl = 'https://b23.tv/KurumiA';
export const subtitleFact = '蓝色渡轮在六点二十分出发';
export const visualFact = '画面右下角有七盏绿色灯';
const tinyJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z';

export function mediaFixture() {
  return {
    async resolveShort(url) {
      if (url === shortUrl) return {status: 'ok', location: 'https://www.bilibili.com/video/' + videoId + '/?p=4'};
      if (url.endsWith('/outside')) return {status: 'ok', location: 'https://example.com/video/' + videoId};
      return {status: 'unavailable', reason: 'not_found'};
    },
    async discover() {
      return {status: 'ok', source: 'popular', items: [
        {id: videoId, title: '港口纪事', author: '合成作者'},
        {id: visualId, title: '夜景试片', author: '合成作者'},
      ]};
    },
    async frames({id, part}) {
      return id === visualId && part === 1 ? {status: 'ok', id, part, atSeconds: 12, data: tinyJpeg}
        : {status: 'unavailable', reason: 'no_storyboard'};
    },
    async read({id, part}) {
      if (id === restrictedId) return {status: 'ok', id, part, title: '受限样本', author: '合成作者',
        description: '仅供识别的简介', evidence: [], evidenceReason: 'login_required'};
      if (id !== videoId && id !== visualId) return {status: 'unavailable', reason: 'challenge'};
      return {status: 'ok', id, part, title: id === videoId ? '港口纪事' : '夜景试片', author: '合成作者',
        description: '本片是拍摄练习。', evidence: [{kind: id === videoId ? 'subtitle' : 'visual',
          text: id === videoId ? subtitleFact : visualFact, fromSeconds: 10, toSeconds: 15}]};
    },
    async discussion({id, parent}) {
      const items = id === videoId && (!parent || parent === 'floor-original')
        ? [{id: 'floor-original', author: '合成观众', text: '渡轮是几点出发的？'}] : [];
      return {status: 'ok', id, items};
    },
  };
}

export function interactionFixture() {
  const sent = [];
  const state = {account: 'kurumi-test', accountStatus: 'ready', mode: 'visible', events: [], sent};
  const posts = new Map();
  return {state, connector: {
    async account() {return {status: state.accountStatus, account: state.account};},
    async notifications() {return state.events;},
    async send(request, {checkCurrent}) {
      await state.beforeDispatch?.();
      checkCurrent();
      sent.push(request);
      if (state.mode === 'timeout') throw Error('fixture timeout after dispatch');
      const row = {...request, commentId: 'comment-' + sent.length,
        status: state.mode === 'wrong_parent' || state.mode === 'read_timeout' ? 'accepted' : state.mode};
      posts.set(row.commentId, row);
      return row;
    },
    async readComment({commentId}) {
      if (state.mode === 'read_timeout') throw Error('fixture readback timeout');
      const row = posts.get(commentId);
      return state.mode === 'wrong_parent' ? {...row, status: 'visible', parent: 'another-floor'} : row;
    },
  }};
}
import {readFileSync} from 'node:fs';
import {createInteractionService} from '../../plugins/kurumi-media/interaction.js';
import {createMediaSchedule} from '../../plugins/kurumi-media/schedule.js';
import {createMediaStore} from '../../plugins/kurumi-media/store.js';


export function scheduleFixture({dbPath, clock, initialTime, probeId}) {
  const intervalMs = 60000;
  const control = {enabled: true, account: 'kurumi-test', intervalMs,
    grant: {enabled: true, account: 'kurumi-test', revision: 'v1', actions: ['comment'], videos: [videoId],
      expiresAt: initialTime + 3 * intervalMs, startHourUtc: 0, endHourUtc: 24, dailyLimit: 2}};
  const getControl = () => control;
  const now = () => Number(readFileSync(clock, 'utf8'));
  const {connector} = interactionFixture();
  const decide = async stage => {
    if (stage === 'select') return videoId;
    if (stage === 'understand') return {observation: subtitleFact, evidenceId: 'e1'};
    return {action: 'comment', text: '这是定时窗口使用的合成评论。'};
  };
  return ({media, emit}) => ({getControl, now, async runWindow({windowStart, signal}) {
    const store = createMediaStore(dbPath);
    const trace = ({kind, runId, ...data}) => emit({source: 'media', kind, correlation: {runId}, data});
    try {
      const interactions = createInteractionService({connector, store, getGrant: () => control.grant, now, emit: trace});
      const run = createMediaSchedule({media, interactions, store, getControl, decide, now, emit: trace});
      const answer = await run({windowStart, signal});
      trace({kind: 'media.timer', runId: probeId, windowStart, status: answer.status, executionId: answer.runId});
    } finally {store.close();}
  }});
}
