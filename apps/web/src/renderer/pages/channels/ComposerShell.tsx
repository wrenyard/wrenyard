import { ArrowUp, LoaderCircle, Plus } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type FormHTMLAttributes, type ReactNode } from 'react';
import { useShellLayout } from '../../lib/layout';
import { cn } from 'cn';
import { composerEnterAction } from './ChannelComposer';

/** The transparent border keeps a 40/44 px target around a 32/36 px circle. */
function control(mobile: boolean) {
  return cn('flex shrink-0 items-center justify-center rounded-full border-4 border-transparent bg-clip-padding transition-colors disabled:opacity-40',
    mobile ? 'size-11' : 'size-10');
}
const quiet = 'bg-surface-container text-muted-foreground hover:bg-surface-container-high hover:text-foreground';

/** The file picker of the composer: a small round "+" that hides its input. */
export function ComposerPicker({ label, title = label, accept, disabled, multiple = true, onChange }: {
  label: string; title?: string; accept: string; disabled?: boolean; multiple?: boolean; onChange: (files: File[]) => void;
}) {
  const mobile = useShellLayout() === 'compact';
  return <label className={cn(control(mobile), quiet, 'focus-within:ring-2 focus-within:ring-primary', disabled ? 'cursor-default opacity-40' : 'cursor-pointer')} title={title}>
    <Plus className="size-4" aria-hidden="true" />
    <input type="file" accept={accept} multiple={multiple} className="sr-only" aria-label={title} disabled={disabled}
      onChange={event => { onChange(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
  </label>;
}

/** Use the compact width even when expanded so a wider text row cannot cause a layout loop. */
function measureWrap(probe: HTMLElement) {
  return probe.scrollHeight - probe.clientHeight > 4;
}

/** Keep one textarea mounted across both layouts to preserve focus, selection and composition. */
export function ComposerShell({ label, placeholder, submitLabel = '发送', compact = false, disabled = false, sending = false, over = false,
  ready: canSend, text, field, form, above, tray, picker, status, error, sendKey, onSubmit }: {
  label: string; placeholder?: string; submitLabel?: string; compact?: boolean; disabled?: boolean; sending?: boolean; over?: boolean;
  /** Whether the draft may be sent; defaults to a non-empty text. */
  ready?: boolean;
  text: string; field?: ComponentPropsWithRef<'textarea'>; form?: FormHTMLAttributes<HTMLFormElement>;
  above?: ReactNode; tray?: ReactNode; picker: ReactNode; status?: ReactNode; error?: string; sendKey?: 'enter' | 'mod-enter'; onSubmit: () => void;
}) {
  const layout = useShellLayout();
  const mobile = layout === 'compact';
  const ready = (canSend ?? Boolean(text.trim())) && !sending && !disabled;
  const probe = useRef<HTMLDivElement>(null);
  const [wrapped, setWrapped] = useState(false);
  const expanded = Boolean(tray || error || text.includes('\n') || wrapped);
  useLayoutEffect(() => {
    if (probe.current) setWrapped(measureWrap(probe.current));
  }, [text, layout]);
  useLayoutEffect(() => {
    const el = probe.current!;
    const observer = new ResizeObserver(() => setWrapped(measureWrap(el)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // Font, line height and padding are shared by the compact field and its probe.
  const line = mobile ? 'h-9 py-1.5 text-base leading-6' : 'h-8 py-1 text-sm leading-6';
  return <form data-composer="" data-composer-mode={expanded ? 'expanded' : 'compact'} {...form}
    className={cn('relative flex shrink-0 flex-wrap items-center border border-border/80 bg-surface-canvas transition-colors focus-within:border-primary/45',
      expanded ? 'rounded-lg' : 'rounded-full',
      over && 'border-primary bg-primary/5', disabled && 'bg-surface-container-low')}
    onSubmit={event => { event.preventDefault(); onSubmit(); }}>
    {above}
    <div ref={probe} data-composer-probe="" aria-hidden="true" className={cn(line, mobile ? 'inset-x-11' : 'inset-x-10',
      'pointer-events-none invisible absolute top-0 overflow-hidden px-2 whitespace-pre-wrap break-words')}>{text}</div>
    {tray && <div className="order-1 w-full min-w-0">{tray}</div>}
    <div className={expanded ? 'order-4' : 'order-1'}>{picker}</div>
    <textarea aria-label={label} placeholder={placeholder ?? label} value={text} disabled={disabled} rows={1} maxLength={40000} {...field}
      onKeyDown={event => {
        field?.onKeyDown?.(event);
        if (event.defaultPrevented) return;
        const isComposing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
        if (sendKey && (event.metaKey || event.ctrlKey) !== (sendKey === 'mod-enter')) return;
        if (composerEnterAction({ key: event.key, shiftKey: event.shiftKey, isComposing, layout }) !== 'send') return;
        event.preventDefault();
        if (ready) onSubmit();
      }}
      className={cn('resize-none bg-transparent outline-none placeholder:text-muted-foreground/80 disabled:cursor-not-allowed',
        expanded ? cn('order-2 w-full px-3.5 pt-2.5 pb-1.5 text-sm leading-relaxed [field-sizing:content] overflow-y-auto',
          mobile ? 'text-base max-h-[40dvh]' : compact ? 'max-h-40' : 'max-h-[min(15rem,40dvh)]')
          : cn(line, 'order-2 min-w-0 flex-1 overflow-hidden px-2'))} />
    {error && <p role="alert" className="order-3 w-full px-3.5 pb-1 text-xs text-destructive">{error}</p>}
    {status && <div className={cn('min-w-0 truncate pl-1 text-xs text-muted-foreground', expanded ? 'order-5 flex-1' : 'order-3 max-w-40')}>{status}</div>}
    <button type="submit" disabled={!ready} aria-label={submitLabel} title={submitLabel}
      className={cn(control(mobile), 'order-6 ml-auto', ready ? 'bg-primary text-primary-foreground hover:bg-primary/92' : quiet)}>
      {sending ? <LoaderCircle className="size-4 animate-spin" aria-hidden="true" /> : <ArrowUp className="size-4" aria-hidden="true" />}
    </button>
  </form>;
}
