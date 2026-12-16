export interface RemoteEndpoint { url: string; token: string }
/** Custom nodes this browser probes next to the peer registry. Nothing is selected: the Web reaches every node it can. */
export interface ConnectionProfiles { remotes: RemoteEndpoint[] }

export function remoteEndpoint(address: string, token = ''): RemoteEndpoint {
  const url = new URL(address.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入 HTTP(S) 服务地址，令牌请单独填写');
  }
  return { url: url.href.replace(/\/+$/, ''), token: token.trim() };
}
