/** Read the daemon's single-line JSON SSE frames, preserving partial UTF-8 and lines across chunks. */
export async function readEventStream(response: Response, onData: (data: string) => void, onComment?: (comment: string) => void) {
  if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error('事件流不可用');
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (pending + value).split('\n');
      pending = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith('data:')) onData(line.slice(5).trim());
        else if (line.startsWith(':')) onComment?.(line.slice(1).trim());
      }
    }
  } finally { await reader.cancel(); }
}
