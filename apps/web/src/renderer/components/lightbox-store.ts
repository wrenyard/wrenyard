/**
 * Registry and open state of the image lightbox, free of bridge imports so the
 * pure Markdown renderer can register its images too. A thumbnail registers
 * with `useLightboxItem`; opening collects every registered image inside the
 * same `[data-lightbox-root]` in document order.
 */
import { useCallback } from 'react';
import { clearVideoSlot } from '@/renderer/lib/active-video-slot';

/** One image the lightbox can show. */
export interface LightboxItem {
  name: string;
  /** Preview source shown until the original loads, or the only source. */
  src: string;
  /** Verified media path resolved through the owning node only when opened. */
  originalPath?: string;
  /** Original HTTP resource on the browser's own device. */
  localUrl?: string;
  /** Ticket evidence can include playable video as well as still images. */
  mediaType?: 'image' | 'video';
  /** The session file behind the image; enables original resolution and file actions. */
  media?: { sessionId: string; path: string };
}

const ITEMS = new WeakMap<Element, LightboxItem>();

export interface LightboxState {
  items: LightboxItem[];
  index: number;
  /** Focus returns here on close. */
  trigger: HTMLElement;
}

let state: LightboxState | null = null;
const listeners = new Set<() => void>();

/** Replace the open state; `null` closes the lightbox. */
export function setLightboxState(next: LightboxState | null): void {
  if (next !== null) clearVideoSlot();
  state = next;
  for (const listener of listeners) listener();
}

/** A ref callback that registers the element's image while it is mounted. */
export function useLightboxItem(item: LightboxItem | undefined): (element: HTMLElement | null) => void {
  const { name, src, originalPath, localUrl, media, mediaType } = item ?? { name: '', src: '' };
  const sessionId = media?.sessionId;
  const path = media?.path;
  return useCallback((element: HTMLElement | null) => {
    if (element === null || src === '') return;
    ITEMS.set(element, {
      name,
      src,
      ...(originalPath && { originalPath }),
      ...(localUrl && { localUrl }),
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(sessionId === undefined || path === undefined ? {} : { media: { sessionId, path } }),
    });
    element.dataset.lightboxItem = '';
  }, [name, src, originalPath, localUrl, mediaType, sessionId, path]);
}

/** Open the lightbox on a registered thumbnail, with its turn's images as the set. */
export function openLightbox(trigger: HTMLElement): void {
  const root = trigger.closest('[data-lightbox-root]') ?? document.body;
  const elements = [...root.querySelectorAll('[data-lightbox-item]')];
  const items: LightboxItem[] = [];
  let index = 0;
  for (const element of elements) {
    const item = ITEMS.get(element);
    if (item === undefined) continue;
    if (element === trigger) index = items.length;
    items.push(item);
  }
  if (items.length === 0) return;
  setLightboxState({ items, index, trigger });
}

/** Subscribe to the open state. */
export function subscribeLightbox(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The current open state. */
export function lightboxState(): LightboxState | null {
  return state;
}
