export const videoId = 'BV1VpyWzDEZw';
export const visualId = 'BV1ms411Q7vw';
export const restrictedId = 'BV1d8pU6xEZX';
export const shortUrl = 'https://b23.tv/KurumiA';
export const subtitleFact = '蓝色渡轮在六点二十分出发';
export const visualFact = '画面右下角有七盏绿色灯';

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
    async read({id, part}) {
      if (id === restrictedId) return {status: 'ok', id, part, title: '受限样本', author: '合成作者',
        description: '仅供识别的简介', evidence: [], evidenceReason: 'login_required'};
      if (id !== videoId && id !== visualId) return {status: 'unavailable', reason: 'challenge'};
      return {status: 'ok', id, part, title: id === videoId ? '港口纪事' : '夜景试片', author: '合成作者',
        description: '本片是拍摄练习。', evidence: [{kind: id === videoId ? 'subtitle' : 'visual',
          text: id === videoId ? subtitleFact : visualFact, fromSeconds: 10, toSeconds: 15}]};
    },
  };
}
