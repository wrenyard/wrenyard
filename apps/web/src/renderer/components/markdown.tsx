import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { Streamdown, defaultRehypePlugins, type Components, type ExtraProps, type PluginConfig } from 'streamdown';
import { code } from '@streamdown/code';
import { cjk } from '@streamdown/cjk';
import { useShellLayout } from '../lib/layout';
import { FileText } from 'lucide-react';
import { cn } from 'cn';
import {
  attachmentRefUrl,
  isAttachmentRefHost,
  parseAttachmentRefUrl,
  type SessionFile,
} from '@wrenyard/protocol';
import { openLightbox, useLightboxItem } from '@/renderer/components/lightbox-store';
import { TicketLink } from '@/renderer/components/ticket-link';
import { TICKET_KEY_PATTERN, ticketRefKey, ticketRefUrl, type TicketLinkSource } from '@/renderer/lib/ticket-refs';
import {
  MermaidBlock,
  MermaidDarkContext,
} from '@/renderer/components/mermaid-renderer';

const PLUGINS: PluginConfig = {
  code,
  cjk,
  // Custom fenced renderers are consulted before Shiki and before Streamdown's
  // built-in Mermaid branch, so only a `mermaid` fence leaves Shiki untouched.
  // The component reference is module-level and stable, so streaming re-renders
  // never remount it.
  renderers: [{ language: 'mermaid', component: MermaidBlock }],
};

/** Shiki theme per appearance mode; `github-dark-default` matches the dark tokens. */
const SHIKI_THEME = { light: 'github-light', dark: 'github-dark-default' } as const;

type OpenExternal = (href: string) => void;

/** The per-message ticket links, read by the parsed anchor the ticket plugin created. */
const TicketLinks = createContext<TicketLinkSource | undefined>(undefined);

/** Reads one image attachment preview; the embedder binds the session media read. */
type ReadAttachment = (file: SessionFile) => Promise<string | undefined>;

/** Reveals one attachment in the OS file manager; the embedder binds the session bridge. */
type RevealAttachment = (file: SessionFile) => void;

/** The rehype plugin list Streamdown accepts, read off its own prop contract. */
type RehypePlugins = NonNullable<ComponentProps<typeof Streamdown>['rehypePlugins']>;

/** Identity of one attachment entry; both canonical path and hash participate. */
export function attachmentFileIdentity(file: Pick<SessionFile, 'path' | 'hash'>): string {
  return `${file.path}\u0000${file.hash}`;
}

function MarkdownLink({
  href,
  children,
  onClick,
  onOpenExternal,
  ...rest
}: ComponentProps<'a'> & { onOpenExternal?: OpenExternal }) {
  return (
    <a
      {...rest}
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !href) return;
        event.preventDefault();
        onOpenExternal?.(href);
      }}
    >
      {children}
    </a>
  );
}

/** One parsed ticket key in prose: a link to the ticket when the board holds it, plain text otherwise. */
function TicketRef({ ticketKey, children }: { ticketKey: string; children: ReactNode }) {
  const links = useContext(TicketLinks);
  const ticket = links?.tickets.get(ticketKey);
  if (!links || !ticket) return <>{children}</>;
  return <TicketLink ticketKey={ticketKey} title={ticket.title} status={ticket.status} onOpen={links.open} />;
}

/**
 * The per-message attachment directory and lookups. Everything is derived once
 * from the supplied directory: only an exact reference URL that also exists in
 * the directory resolves, and no filesystem-path heuristic is ever applied.
 */
interface AttachmentContext {
  /** Directory keyed by identity: only these exact references resolve. */
  files: ReadonlyMap<string, SessionFile>;
  read: ReadAttachment | undefined;
  reveal: RevealAttachment | undefined;
  /** Session owning the files; enables the lightbox's original image and file actions. */
  sessionId?: string;
}

/** The shared empty context: a message without attachments is always a no-op. */
const EMPTY_ATTACHMENT_CONTEXT: AttachmentContext = {
  files: new Map(),
  read: undefined,
  reveal: undefined,
};

/** The current message's directory, read by the parsed anchor / image hooks. */
const AttachmentDirectory = createContext<AttachmentContext>(EMPTY_ATTACHMENT_CONTEXT);
/** Ticket attachment image renderer passed via context so inline callbacks never remount Markdown `img` nodes. */
const TicketAttachmentImage = createContext<MarkdownProps['attachmentImage']>(undefined);

/**
 * Build the per-message directory from the task files the session produced.
 * The identity map is all the render path needs: which reference is the rich
 * one is decided by document order in the AST transformer below, never by a
 * source-text search, so references inside code, escaped text or nested labels
 * are never mistaken for a real link.
 */
function buildAttachmentDirectory(
  attachments: readonly SessionFile[],
  read: ReadAttachment | undefined,
  reveal: RevealAttachment | undefined,
  sessionId: string | undefined,
): AttachmentContext {
  const files = new Map<string, SessionFile>();
  for (const file of attachments) {
    // Only Task outputs are citable here; user uploads keep their own components.
    if (file.source !== 'task') continue;
    const identity = attachmentFileIdentity(file);
    if (!files.has(identity)) files.set(identity, file);
  }
  return { files, read, reveal, ...(sessionId === undefined ? {} : { sessionId }) };
}

/** Resolve one reserved-host URL to a directory file by exact contract match. */
function resolveAttachment(href: string, context: AttachmentContext): SessionFile | undefined {
  const ref = parseAttachmentRefUrl(href);
  if (ref === undefined) return undefined;
  return context.files.get(attachmentFileIdentity(ref));
}

/** The private hast property the transformer sets on a first reference. */
const ATTACHMENT_PREVIEW_PROP = 'dataWyAttachmentPreview';

/** The read slice of one hast node; only what this walk needs. */
interface HastLikeNode {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: unknown[];
  value?: string;
}

/** Walk one hast subtree in document order, marking first references. */
function markFirstReferences(
  node: unknown,
  refs: ReadonlySet<string>,
  seen: Set<string>,
): void {
  if (typeof node !== 'object' || node === null) return;
  const element = node as HastLikeNode;
  // Only real anchors count: a reserved-host image never becomes the preview.
  if (element.type === 'element' && element.tagName === 'a') {
    const href = element.properties?.href;
    if (typeof href === 'string' && refs.has(href) && !seen.has(href)) {
      seen.add(href);
      element.properties = { ...element.properties, [ATTACHMENT_PREVIEW_PROP]: true };
    }
  }
  if (!Array.isArray(element.children)) return;
  for (const child of element.children) markFirstReferences(child, refs, seen);
}

function attachmentReferencesPlugin(options?: { refs: readonly string[] }): (tree: unknown) => void {
  const refs = new Set(options?.refs ?? []);
  return tree => markFirstReferences(tree, refs, new Set<string>());
}

/** A degraded, inert notice for a reserved-host reference that cannot be resolved. */
function UnavailableAttachment({ label }: { label: ReactNode }) {
  return (
    <span
      className="inline-flex items-center gap-1 rounded-sm border border-dashed px-1 text-xs text-muted-foreground"
      title="此附件引用不可用"
    >
      {label}
      <span className="text-[10px]">（附件不可用）</span>
    </span>
  );
}

/** A later reference to an already-previewed file: usable, but not a preview. */
function AttachmentTextLink({ file, label, onReveal }: {
  file: SessionFile;
  label: ReactNode;
  onReveal: RevealAttachment | undefined;
}) {
  if (onReveal === undefined) return <span>{label}</span>;
  return (
    <button
      type="button"
      className="inline cursor-pointer text-left underline underline-offset-2 hover:text-foreground"
      title={`在文件管理器中显示：${file.name}`}
      onClick={() => onReveal(file)}
    >
      {label}
    </button>
  );
}

/** The first reference to an image: an inline preview at the reference position. */
function InlineImageAttachment({ file, label, onRead, sessionId }: {
  file: SessionFile;
  label: ReactNode;
  onRead: ReadAttachment | undefined;
  sessionId: string | undefined;
}) {
  const [state, setState] = useState<{ src?: string; error?: string }>({});
  useEffect(() => {
    if (onRead === undefined) {
      setState({ error: '预览不可用' });
      return;
    }
    let cancelled = false;
    setState({});
    onRead(file).then((dataUrl) => {
      if (cancelled) return;
      setState(dataUrl === undefined || dataUrl === '' ? { error: '预览不可用' } : { src: dataUrl });
    }).catch(() => {
      if (!cancelled) setState({ error: '预览加载失败' });
    });
    return () => { cancelled = true; };
  }, [file, onRead]);

  const src = state.src;
  const register = useLightboxItem(src === undefined ? undefined : {
    name: file.name,
    src,
    ...(sessionId === undefined ? {} : { media: { sessionId, path: file.path } }),
  });
  return (
    <>
      <button
        ref={register}
        type="button"
        className="my-1 flex max-w-full cursor-zoom-in flex-col overflow-hidden rounded-lg border bg-muted text-left ring-1 ring-foreground/5 disabled:cursor-default"
        title={file.name}
        disabled={src === undefined}
        onClick={(event) => openLightbox(event.currentTarget)}
      >
        {src !== undefined ? (
          <img src={src} alt={file.name} className="max-h-72 w-auto max-w-full object-contain" />
        ) : (
          <span className="flex min-h-16 w-40 items-center justify-center p-2 text-center text-[10px] text-muted-foreground">
            {state.error ?? '加载中…'}
          </span>
        )}
        <span className="block border-t px-2 py-1 text-xs text-muted-foreground">{label}</span>
      </button>
    </>
  );
}

/** The first reference to an ordinary file: a link-style reveal control in place. */
function InlineFileAttachment({ file, label, onReveal }: {
  file: SessionFile;
  label: ReactNode;
  onReveal: RevealAttachment | undefined;
}) {
  if (onReveal === undefined) return <span>{label}</span>;
  return (
    <button
      type="button"
      className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded-lg border bg-muted/60 px-2 py-0.5 align-middle text-xs ring-1 ring-foreground/5 hover:bg-muted"
      title={`在文件管理器中显示：${file.name}`}
      onClick={() => onReveal(file)}
    >
      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{label}</span>
    </button>
  );
}

/** One parsed anchor whose href is on the reserved attachment host. */
function AttachmentReference({ href, label, node, context }: {
  href: string;
  label: ReactNode;
  node: ExtraProps['node'];
  context: AttachmentContext;
}) {
  const file = resolveAttachment(href, context);
  if (file === undefined) return <UnavailableAttachment label={label} />;
  const first = node?.properties?.[ATTACHMENT_PREVIEW_PROP] === true;
  if (!first) return <AttachmentTextLink file={file} label={label} onReveal={context.reveal} />;
  return file.kind === 'image'
    ? <InlineImageAttachment file={file} label={label} onRead={context.read} sessionId={context.sessionId} />
    : <InlineFileAttachment file={file} label={label} onReveal={context.reveal} />;
}

/**
 * Default image rendering for a non-reserved source. It forwards the hast node
 * so the surrounding paragraph still unwraps a standalone image, while keeping
 * the hast-only `node` prop off the DOM element.
 */
function PlainImage({ node: _node, ...rest }: ComponentProps<'img'> & ExtraProps) {
  const mobile = useShellLayout() === 'compact';
  const ref = useLightboxItem(mobile && typeof rest.src === 'string' ? { src: rest.src, name: rest.alt || '图片' } : undefined);
  if (mobile) return <button ref={ref} type="button" aria-label={`放大图片 · ${rest.alt || '图片'}`} className="max-w-full" onClick={event => openLightbox(event.currentTarget)}><img {...rest} className="h-auto max-w-full" /></button>;
  return <img {...rest} />;
}

/**
 * Link safety stays in the pure renderer: the anchor never navigates in-app.
 * The embedder injects the external opener (the main-app shell bridge or the
 * narrow panel bridge), so this module loads without shell side
 * effects. Reserved-host references are read from the parsed anchor / image
 * nodes and never reach the external opener.
 */
// Wrap the parsed fence so Streamdown still receives its original pre/code subtree (including Mermaid fences).
function scrollFencesPlugin() {
  function visit(parent: HastLikeNode) {
    parent.children?.forEach((child, index, children) => {
      const node = child as HastLikeNode;
      if (node.tagName === 'pre') children[index] = { type: 'element', tagName: 'div', properties: {
        dataScrollX: '', className: ['max-w-full', 'overflow-x-auto', 'overscroll-x-contain'],
      }, children: [node] };
      else visit(node);
    });
  }
  return visit;
}
function ScrollX({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    function edges() {
      if (!el) return;
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      el.style.maskImage = left || right ? `linear-gradient(to right, ${left ? 'transparent, black 10px' : 'black'}, ${right ? 'black calc(100% - 10px), transparent' : 'black'})` : '';
    }
    const observer = new ResizeObserver(edges);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    el.addEventListener('scroll', edges);
    return () => { observer.disconnect(); el.removeEventListener('scroll', edges); };
  }, []);
  return <div ref={ref} data-scroll-x="" className="max-w-full overflow-x-auto overscroll-x-contain">{children}</div>;
}
const ticketImagePrefix = 'https://ticket-attachment.invalid/';

function ticketImagesPlugin() {
  function visit(node: HastLikeNode) {
    const src = node.properties?.src;
    if (node.tagName === 'img' && typeof src === 'string' && src.startsWith('attachment:')) {
      node.properties!.src = ticketImagePrefix + encodeURIComponent(src.slice('attachment:'.length));
    }
    node.children?.forEach(child => visit(child as HastLikeNode));
  }
  return visit;
}

/** Wraps every ticket key written in prose in an anchor the link component resolves; code and existing links keep their text. */
function ticketRefsPlugin() {
  const pattern = new RegExp(`(${TICKET_KEY_PATTERN.source})`, 'gi');
  function visit(node: HastLikeNode) {
    if (!Array.isArray(node.children)) return;
    if (node.tagName === 'pre' || node.tagName === 'code' || node.tagName === 'a') return;
    const children: unknown[] = [];
    for (const child of node.children) {
      const part = child as HastLikeNode;
      if (part.type !== 'text') {
        visit(part);
        children.push(child);
        continue;
      }
      const pieces = (part.value ?? '').split(pattern);
      for (let index = 0; index < pieces.length; index++) {
        const piece = pieces[index];
        if (!piece) continue;
        children.push(index % 2
          ? { type: 'element', tagName: 'a', properties: { href: ticketRefUrl(piece.toUpperCase()) }, children: [{ type: 'text', value: piece }] }
          : { type: 'text', value: piece });
      }
    }
    node.children = children;
  }
  return visit;
}

function createComponents(onOpenExternal: OpenExternal | undefined, compact: boolean): Components {
  return {
    ...(compact && {
      table: ({ node: _node, ...props }: ComponentProps<'table'> & ExtraProps) => <ScrollX><table {...props} /></ScrollX>,
    }),
    a: (props) => {
      const context = useContext(AttachmentDirectory);
      const href = props.href;
      if (typeof href === 'string' && isAttachmentRefHost(href)) {
        return <AttachmentReference href={href} label={props.children} node={props.node} context={context} />;
      }
      const ticketKey = ticketRefKey(href);
      if (ticketKey !== undefined) return <TicketRef ticketKey={ticketKey}>{props.children}</TicketRef>;
      return <MarkdownLink {...props} onOpenExternal={onOpenExternal} />;
    },
    img: (props) => {
      const attachmentImage = useContext(TicketAttachmentImage);
      const src = props.src;
      if (typeof src === 'string' && src.startsWith(ticketImagePrefix)) {
        const alt = props.alt || '图片';
        return attachmentImage?.(src.slice(ticketImagePrefix.length), alt) ?? <UnavailableAttachment label={alt} />;
      }
      if (typeof src === 'string' && isAttachmentRefHost(src)) {
        return <UnavailableAttachment label={typeof props.alt === 'string' ? props.alt : '图片'} />;
      }
      return <PlainImage {...props} />;
    },
  };
}

export interface MarkdownProps {
  children: string;
  streaming?: boolean;
  className?: string;
  /** Resolved dark appearance; the embedder supplies it instead of reading the appearance store. */
  dark?: boolean;
  /** Opens http(s) links out of process; the anchor itself never navigates. */
  onOpenExternal?: OpenExternal;
  /** Task files the message may reference; only their exact reference URLs render in place. */
  attachments?: readonly SessionFile[];
  /** Reads one image attachment preview; the embedder binds the session media read. */
  onReadAttachment?: ReadAttachment;
  /** Reveals one attachment in the OS file manager; the embedder binds the session bridge. */
  onRevealAttachment?: RevealAttachment;
  /** Session owning the attachments, for the image lightbox. */
  attachmentSessionId?: string;
  /** Renders ticket image references parsed from Markdown. */
  attachmentImage?: (id: string, alt: string) => ReactNode;
  /** Links ticket keys written in prose outside code and existing links to the tickets the local board holds. */
  ticketLinks?: TicketLinkSource;
}

/**
 * Streamdown configured for the conversation surface: code + CJK plugins, with
 * Mermaid fences routed to a lazily loaded diagram component. Other fenced code
 * is highlighted with the JavaScript Shiki engine.
 */
export function Markdown({
  children,
  streaming = false,
  className,
  dark = false,
  onOpenExternal,
  attachments,
  onReadAttachment,
  onRevealAttachment,
  attachmentSessionId,
  attachmentImage,
  ticketLinks,
}: MarkdownProps) {
  // A message without attachments shares one stable empty context, so the
  // streaming path never re-renders settled blocks; a message with attachments
  // computes its directory once, deterministically, from the supplied files.
  const context = useMemo(
    () => (attachments === undefined || attachments.length === 0
      ? EMPTY_ATTACHMENT_CONTEXT
      : buildAttachmentDirectory(attachments, onReadAttachment, onRevealAttachment, attachmentSessionId)),
    [attachments, onReadAttachment, onRevealAttachment, attachmentSessionId],
  );
  // A message with an attachment directory parses the whole committed reply at
  // once. The transformer below walks the parsed tree and marks the first
  // reference of each identity, so it must see the whole message rather than
  // one streamed block at a time; it is appended after Streamdown's default
  // raw/sanitize/harden plugins, keeping that protection intact. Committed reply
  // text is static Markdown, so force static parsing here (no animation and no
  // caret, which are streaming-only affordances).
  const attachmentStatic = attachments !== undefined && attachments.length > 0;
  const compact = useShellLayout() === 'compact';
  // The ticket plugin runs after the default raw/sanitize/harden plugins, on the sanitized tree, so its anchors
  // are never stripped; it wraps every key it finds and the link component decides against the board.
  const linkTickets = ticketLinks !== undefined;
  const hasAttachmentImage = attachmentImage !== undefined;
  const rehypePlugins = useMemo<RehypePlugins | undefined>(() => {
    if (context.files.size === 0 && !compact && !hasAttachmentImage && !linkTickets) return undefined;
    const refs = [...context.files.values()].map(attachmentRefUrl);
    return [
      ...(hasAttachmentImage ? [ticketImagesPlugin] : []),
      ...Object.values(defaultRehypePlugins),
      ...(linkTickets ? [ticketRefsPlugin] : []),
      ...(compact ? [scrollFencesPlugin] : []),
      [attachmentReferencesPlugin, { refs }],
    ];
  }, [context, compact, hasAttachmentImage, linkTickets]);
  const components = useMemo(() => createComponents(onOpenExternal, compact), [onOpenExternal, compact]);
  // Streamdown takes a [light, dark] pair; pin both slots to the active theme so
  // highlighting follows the resolved appearance instead of the CSS `dark:` class.
  const shikiTheme: [string, string] = dark
    ? [SHIKI_THEME.dark, SHIKI_THEME.dark]
    : [SHIKI_THEME.light, SHIKI_THEME.light];

  return (
    <MermaidDarkContext.Provider value={dark}>
      <TicketLinks.Provider value={ticketLinks}>
      <TicketAttachmentImage.Provider value={attachmentImage}>
      <AttachmentDirectory.Provider value={context}>
        <Streamdown
          mode={attachmentStatic ? 'static' : streaming ? 'streaming' : 'static'}
          isAnimating={attachmentStatic ? false : streaming}
          animated={!attachmentStatic && streaming ? { animation: 'fadeIn', duration: 100, stagger: 0, easing: 'ease-out' } : false}
          caret={attachmentStatic ? undefined : 'block'}
          plugins={PLUGINS}
          {...(rehypePlugins === undefined ? {} : { rehypePlugins })}
          shikiTheme={shikiTheme}
          components={components}
          className={cn(
            'text-sm select-text',
            // Orphan control: prose paragraphs avoid a lone trailing word and
            // headings balance their lines. Overflow and break utilities are
            // descendant-scoped so inherited text-wrap never reaches code, pre
            // or table content.
            '[&_p]:text-pretty',
            '[&_h1]:text-balance [&_h2]:text-balance [&_h3]:text-balance',
            '[&_h4]:text-balance [&_h5]:text-balance [&_h6]:text-balance',
            // Fenced code blocks and wide tables scroll inside their own box
            // instead of widening the page; streamdown already preserves code
            // whitespace so no whitespace utility is needed on pre.
            '[&_pre]:overflow-x-auto',
            compact ? 'min-w-0 max-w-full [overflow-wrap:anywhere] [&_th]:whitespace-nowrap [&_td]:min-w-32 [&_pre]:text-[12.5px] [&_pre]:[tab-size:2]' : '[&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto',
            // Long inline code, links and unbreakable prose words wrap; inline
            // code breaking stays scoped to code not inside a pre block.
            '[&_:not(pre)>code]:break-all',
            '[&_a]:break-all',
            '[&_p]:break-words [&_li]:break-words',
            className,
          )}
        >
          {children}
        </Streamdown>
      </AttachmentDirectory.Provider>
      </TicketAttachmentImage.Provider>
      </TicketLinks.Provider>
    </MermaidDarkContext.Provider>
  );
}
