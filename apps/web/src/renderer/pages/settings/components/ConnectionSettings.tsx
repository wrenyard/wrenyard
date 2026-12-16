import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { Trash2 } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/renderer/components/ui/button';
import { Input } from '@/renderer/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/renderer/components/ui/table';
import { NodeDot, RPC_UNREACHABLE } from '@/renderer/components/node-dot';
import { NO_NODE, readProfiles, saveCustomNodes, withRemote, withoutRemote } from '@/renderer/lib/connection-profiles';
import { formatNodeRoute, formatNodeVersion } from '@/renderer/lib/format';
import { nodeKey } from '@/renderer/lib/node-identity';
import { useNodes } from '@/renderer/lib/queries';
import { transport } from '@/renderer/lib/node-transport';
import type { ConnectionProfiles } from '@/remote-endpoint';

const dash = '—';

/** The devices, their active routes and whether the mesh is enabled. */
export function ConnectionNodesControl() {
  const nodes = useNodes();
  const mesh = useSyncExternalStore(transport.subscribe, transport.meshEnabled, transport.meshEnabled);
  // Two devices may share a name: the first eight characters of their identity then tell them apart.
  const named = new Map<string, number>();
  for (const node of nodes) named.set(node.name, (named.get(node.name) ?? 0) + 1);
  return <div className="flex w-full flex-col gap-3 text-sm">
    <p className="text-muted-foreground">自组网：{mesh ? '已开启' : '未开启'}</p>
    {nodes.length === 0 ? <p className="text-muted-foreground">{NO_NODE}</p> : <Table aria-label="节点">
      <TableHeader><TableRow>
        <TableHead>名称</TableHead><TableHead>线路</TableHead><TableHead>地址</TableHead><TableHead>版本</TableHead><TableHead>延迟</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {nodes.map(node => <TableRow key={nodeKey(node)} data-device-online={node.online}>
          <TableCell className="font-medium"><span className="inline-flex items-center gap-2"><NodeDot online={node.online} rpcUnreachable={node.rpcUnreachable} />{node.name}
            {(named.get(node.name) ?? 0) > 1 && node.nodeId && <span className="font-mono text-xs text-muted-foreground">{node.nodeId.slice(0, 8)}</span>}</span></TableCell>
          <TableCell className={cn(!node.online && 'text-muted-foreground')}>{formatNodeRoute(node)}
            {node.rpcUnreachable && <span className="ml-2 text-warning">{RPC_UNREACHABLE}</span>}</TableCell>
          <TableCell className="max-w-64"><code className="block select-text truncate" title={node.base}>{node.base ?? dash}</code></TableCell>
          <TableCell className="font-mono tabular-nums">{formatNodeVersion(node.version) ?? dash}</TableCell>
          <TableCell className="font-mono tabular-nums">{node.latencyMs === undefined ? dash : `${node.latencyMs} ms`}</TableCell>
        </TableRow>)}
      </TableBody>
    </Table>}
  </div>;
}

/** The custom nodes of this browser: an address and an optional token for a direct connection. */
export function ConnectionCustomNodesControl() {
  const [profiles, setProfiles] = useState(readProfiles);
  const [address, setAddress] = useState('');
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const save = (next: ConnectionProfiles) => {
    try { saveCustomNodes(next); setProfiles(next); setError(''); }
    catch { setError('无法保存连接，请检查浏览器存储权限'); }
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    const current = readProfiles();
    try {
      const { remotes } = withRemote(current, address, token);
      save({ ...current, remotes });
      setAddress('');
      setToken('');
    } catch { setError('请输入有效的 HTTP(S) 地址，令牌请单独填写'); }
  };
  return <div className="flex w-full flex-col gap-2">
    <p className="text-xs text-muted-foreground">保存后，本浏览器会立即探测该直连地址。</p>
    {profiles.remotes.length > 0 && <ul aria-label="自定义节点" className="grid gap-1">
      {profiles.remotes.map(node => <li key={node.url} className="flex items-center gap-1">
        <code className="select-text flex-1 truncate text-sm">{node.url}</code>
        <Button variant="ghost" size="icon-sm" aria-label={`删除 ${node.url}`} onClick={() => save(withoutRemote(readProfiles(), node.url))}><Trash2 /></Button>
      </li>)}
    </ul>}
    <form className="flex flex-wrap items-center gap-2" onSubmit={add}>
      <Input aria-label="地址" placeholder="地址" type="url" required value={address} onChange={event => setAddress(event.target.value)} className="max-w-80" />
      <Input aria-label="令牌" placeholder="令牌（可选）" type="password" autoComplete="off" value={token} onChange={event => setToken(event.target.value)} className="w-44" />
      <Button type="submit" size="sm" variant="outline">保存</Button>
      {error !== '' && <p role="alert" className="text-xs text-destructive">{error}</p>}
    </form>
  </div>;
}
