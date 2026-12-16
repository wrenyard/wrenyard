import type { LedgerEvent, SessionEventsResult, SessionMediaReadParams, SessionSummary } from '@wrenyard/protocol/session';
import { webRpc } from './web-transport';

interface SessionMediaReadResult {
  dataUrl?: string;
  mime?: string;
  path?: string;
}

async function snapshot(sessionId: string): Promise<LedgerEvent[]> {
  let afterSeq = 0;
  const events: SessionEventsResult['events'] = [];
  while (true) {
    const page = await webRpc<SessionEventsResult>('session.events', { sessionId, afterSeq });
    events.push(...page.events);
    afterSeq = page.events.at(-1)?.seq ?? afterSeq;
    if (!page.events.length || afterSeq >= page.lastSeq) return events;
  }
}

export function createWebSession() {
  const mediaRead = (request: SessionMediaReadParams) => webRpc<SessionMediaReadResult>('session.media.read', request);
  async function mediaBlob(request: Parameters<typeof mediaRead>[0]) {
    const { dataUrl } = await mediaRead(request);
    if (!dataUrl) throw new Error('此附件没有浏览器预览');
    const [header, encoded] = dataUrl.split(',');
    return new Blob([Uint8Array.from(atob(encoded!), c => c.charCodeAt(0))], { type: header!.slice(5).split(';')[0] });
  }
  async function download(request: Parameters<typeof mediaRead>[0]) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await mediaBlob(request));
    link.download = request.path.split(/[\\/]/).at(-1) ?? 'attachment';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }
  return {
    list: async () => (await webRpc<{ sessions: SessionSummary[] }>('session.list')).sessions,
    ledgerSnapshot: snapshot,
    mediaRead,
    readOriginalMedia: async (params: SessionMediaReadParams) => (await mediaRead(params)).dataUrl,
    openMedia: download, revealMedia: download,
    copyMedia: async (params: SessionMediaReadParams) => { const blob = await mediaBlob(params); await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]); },
  };
}
