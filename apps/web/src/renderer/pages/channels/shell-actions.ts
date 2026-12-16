/**
 * Shell actions for channel surfaces, loaded on first use: the desktop facade
 * and toast host have module-load side effects that the pure renderers (and
 * their server-rendered tests) must not trigger.
 */
export function isWebLink(href: string): boolean {
  try { return ['http:', 'https:'].includes(new URL(href).protocol); }
  catch { return false; }
}

export async function copyToClipboard(text: string, notice?: string): Promise<void> {
  const { copyText } = await import('../../lib/desktop');
  await copyText(text);
  if (notice) (await import('../../lib/notify')).toast(notice);
}

/** Web links open out of process; a local path is copied, never navigated. */
export function openChannelLink(href: string): void {
  if (isWebLink(href)) {
    void import('../../lib/desktop').then(({ shell }) => shell.openExternal(href)).catch(() => undefined);
    return;
  }
  let path = href;
  try { path = decodeURI(href); } catch { /* keep the raw reference */ }
  void copyToClipboard(path, '已复制本地路径').catch(() => undefined);
}
