import { useState, type ClipboardEvent, type DragEvent } from 'react';
import { ImagePlus, Plus, X } from 'lucide-react';
import { MAX_TICKET_ATTACHMENT_BYTES, MAX_TICKET_ATTACHMENTS_PER_UPLOAD, TICKET_ATTACHMENT_TYPES } from '@wrenyard/protocol/common';
import type { WorkspaceBridge } from '../../../workspace-bridge';

function hasFiles(event: DragEvent) {
  return !!event.dataTransfer && (event.dataTransfer.types.includes('Files') || event.dataTransfer.files.length > 0);
}

/** What one composer accepts: the MIME types, the size of one file, and the message for a file of another type. */
export interface FilePolicy {
  types: readonly string[];
  maxBytes: number;
  /** The larger limit of `.mp4` and `.webm` files. */
  videoMaxBytes?: number;
  unsupported: string;
}
export const ticketFileAccept = `${TICKET_ATTACHMENT_TYPES.join(',')},.html,.htm,.md,.markdown,.txt,.pdf,.mp4,.webm`;
const ticketFiles: FilePolicy = { types: TICKET_ATTACHMENT_TYPES, maxBytes: MAX_TICKET_ATTACHMENT_BYTES, unsupported: '请选择图片、Markdown、HTML、文本、PDF、MP4 或 WebM 文件。' };

export function useTicketFiles(disabled: boolean, policy: FilePolicy = ticketFiles) {
  const allowedTypes = policy.types;
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState('');
  const [over, setOver] = useState(false);
  function add(items: File[]) {
    if (disabled || !items.length) return;
    const limit = (file: File) => policy.videoMaxBytes && /\.(mp4|webm)$/i.test(file.name) ? policy.videoMaxBytes : policy.maxBytes;
    const oversized = items.find(file => file.size > limit(file));
    if (oversized) { setError(`单个附件不能超过 ${limit(oversized) / 1024 / 1024} MB。`); return; }
    if (items.some(file => file.type && file.type !== 'application/octet-stream' && !allowedTypes.includes(file.type)
      && !(allowedTypes.includes('text/html') && /\.html?$/i.test(file.name)))) {
      setError(policy.unsupported); return;
    }
    if (files.length + items.length > MAX_TICKET_ATTACHMENTS_PER_UPLOAD) { setError(`一次最多添加 ${MAX_TICKET_ATTACHMENTS_PER_UPLOAD} 个附件。`); return; }
    setFiles([...files, ...items]);
    setError('');
  }
  const inputEvents = {
    onPaste(event: ClipboardEvent) {
      const files = [...event.clipboardData.files];
      if (!files.length) return;
      // Keep pasted text when the clipboard also contains a text representation.
      if (!event.clipboardData.getData('text/plain')) event.preventDefault();
      add(files);
    },
    onDragOver(event: DragEvent) { if (hasFiles(event)) { event.preventDefault(); setOver(!disabled); } },
    onDragLeave(event: DragEvent) { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); },
    onDrop(event: DragEvent) {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setOver(false);
      add([...event.dataTransfer.files]);
    },
  };
  return { files, error, over, inputEvents, add, remove: (index: number) => { setFiles(current => current.filter((_, i) => i !== index)); setError(''); },
    clear: () => { setFiles([]); setError(''); setOver(false); } };
}

type Selection = ReturnType<typeof useTicketFiles>;
export function TicketFilePicker({ selection, disabled, inset = false, compact = false }: { selection: Selection; compact?: boolean; disabled: boolean; inset?: boolean }) {
  return <div className="min-w-0 space-y-1.5">
    <label className="relative inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-container hover:text-foreground focus-within:ring-2 focus-within:ring-primary">
      {compact ? <Plus size={14} aria-hidden="true" /> : <><ImagePlus size={16} aria-hidden="true" /> 添加附件</>}
      <input type="file" accept={ticketFileAccept} multiple aria-label="添加附件" className="sr-only" disabled={disabled}
        onChange={event => { selection.add(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
    </label>
    {selection.files.length > 0 && <ul aria-label={selection.files.every(file => file.type.startsWith('image/')) ? '待上传图片' : '待上传附件'} className="flex flex-wrap gap-1.5 text-xs">
      {selection.files.map((file, index) => <li key={`${index}-${file.name}`} className={`inline-flex max-w-full items-center gap-1.5 rounded-lg px-2 py-1 ${inset ? 'bg-surface-container' : 'border bg-surface-canvas'}`}>
        <span className="truncate" title={file.name}>{file.name}</span>
        <button type="button" disabled={disabled} aria-label={`移除 ${file.name}`} className="shrink-0 hover:text-destructive" onClick={() => selection.remove(index)}><X size={14} /></button>
      </li>)}
    </ul>}
    {selection.error && <p role="alert" className="text-xs text-destructive">{selection.error}</p>}
  </div>;
}

export async function uploadAttachmentFiles(files: readonly File[], stage: (input: { name: string; data: string }) => Promise<{ token: string }>) {
  if (!files.length) return undefined;
  const tokens: string[] = [];
  for (const file of files) {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
      reader.onerror = () => reject(reader.error ?? new Error('无法读取附件。'));
      reader.readAsDataURL(file);
    });
    tokens.push((await stage({ name: file.name, data })).token);
  }
  return tokens;
}

export function uploadTicketFiles(api: WorkspaceBridge['ticket'], files: readonly File[]) {
  return uploadAttachmentFiles(files, api.attachment.upload);
}
