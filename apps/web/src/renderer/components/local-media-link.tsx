import { useSyncExternalStore } from 'react';
import { ExternalLink } from 'lucide-react';
import { transport } from '../lib/node-transport';
import { localMediaUrl } from '../lib/use-evidence-source';
import { buttonVariants } from './ui/button';

const label = '在浏览器新标签页打开';

export function LocalMediaLink({ href }: { href: string }) {
  // The lightbox keeps a snapshot of the item even if its node goes offline.
  const path = href.startsWith('/') ? href : new URL(href).pathname;
  const available = useSyncExternalStore(transport.subscribe, () => localMediaUrl(path) === href);
  if (!available) return null;
  return <a href={href} target="_blank" rel="noopener noreferrer" aria-label={label} title={label}
    className={buttonVariants({ variant: 'ghost', size: 'icon-sm', className: 'text-muted-foreground hover:text-foreground' })}>
    <ExternalLink aria-hidden="true" />
  </a>;
}
