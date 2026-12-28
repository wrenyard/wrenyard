import { useCallback, useEffect, useState, type Ref } from 'react';

function supportsIntersectionObserver(): boolean {
  if (typeof IntersectionObserver === 'undefined') return false;
  // happy-dom ships a no-op IntersectionObserver stub (`// TODO: Implement`) that never fires callbacks.
  const observe = IntersectionObserver.prototype?.observe;
  return typeof observe === 'function' && !/TODO:\s*Implement/.test(String(observe));
}

/**
 * Observe whether an element is within the viewport (with margin) so cross-origin media
 * does not fetch while off-screen or hidden inside `<Activity mode="hidden">`.
 */
export function useInViewport<T extends Element = HTMLElement>(options?: { rootMargin?: string; disabled?: boolean }) {
  const rootMargin = options?.rootMargin ?? '240px 0px';
  const disabled = options?.disabled === true;
  const supported = !disabled && supportsIntersectionObserver();
  const [element, setElement] = useState<T | null>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!supported || !element) return;
    const observer = new IntersectionObserver(
      entries => {
        const entry = entries[entries.length - 1];
        if (entry) setVisible(entry.isIntersecting);
      },
      { rootMargin },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, rootMargin, supported]);

  const ref = useCallback((node: T | null) => {
    setElement(node);
  }, []);

  return { ref, visible: supported ? visible : true };
}

/** Combine multiple callback or object refs into a single callback ref. */
export function mergeRefs<T>(...refs: Array<Ref<T> | undefined>) {
  return (node: T | null) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === 'function') ref(node);
      else (ref as { current: T | null }).current = node;
    }
  };
}
