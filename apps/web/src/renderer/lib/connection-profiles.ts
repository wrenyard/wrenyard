import { remoteEndpoint, type RemoteEndpoint, type ConnectionProfiles } from '../../remote-endpoint';

export function withRemote(profiles: ConnectionProfiles, address: string, token: string): ConnectionProfiles {
  const remote = remoteEndpoint(address, token);
  return { remotes: [...profiles.remotes.filter(entry => entry.url !== remote.url), remote] };
}

export function withoutRemote(profiles: ConnectionProfiles, address: string): ConnectionProfiles {
  return { remotes: profiles.remotes.filter(entry => entry.url !== address) };
}

export const profileKey = 'wrenyard.connection.profiles';
/** The daemon of the device the browser runs on; it is not the page origin once the Web is hosted elsewhere. */
export const LOCAL_NODE_URL = 'http://127.0.0.1:47821';
export const LOCAL_NODE_LABEL = '本机节点';
/** Shown by the node entry and the settings node table while no node answers a probe. */
export const NO_NODE = '暂无可用节点';

export function isLoopback(host: string) {
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Custom nodes saved in this browser. A selection saved by an older Web App is ignored. */
export function readProfiles(): ConnectionProfiles {
  if (typeof window === 'undefined') return { remotes: [] };
  try {
    const saved = JSON.parse(localStorage.getItem(profileKey) ?? 'null');
    if (saved && typeof saved === 'object' && Array.isArray(saved.remotes)) {
      return { remotes: saved.remotes.flatMap((entry: RemoteEndpoint) => {
        try { return [remoteEndpoint(entry.url, entry.token)] } catch { return [] }
      }) };
    }
  } catch { /* An unreadable preference can be replaced from the settings page. */ }
  return { remotes: [] };
}

/** Saving a custom node only changes the candidate list; the transport picks it up without a page reload. */
export function saveCustomNodes(next: ConnectionProfiles) {
  localStorage.setItem(profileKey, JSON.stringify({ remotes: next.remotes }));
  window.dispatchEvent(new Event('web-profiles-changed'));
}

/** Resolve the hosted API base for a non-loopback page: app.wrenyard.com connects directly to api.wrenyard.com (Tunnel), bypassing Worker proxy limits. */
export function hostedApiBase(page: { origin: string; hostname: string }): string {
  return page.hostname === 'app.wrenyard.com' ? 'https://api.wrenyard.com' : page.origin;
}

/** The page's own origin; the loopback node URL outside a browser. */
export const pageOrigin = typeof location === 'undefined' ? LOCAL_NODE_URL : location.origin;
export const pageLocation = (): { origin: string; hostname: string } =>
  typeof location === 'undefined' ? new URL(LOCAL_NODE_URL) : location;
