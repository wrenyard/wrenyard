export const CREATE_TICKET = 'shell-create-ticket';

export function listen<T>(name: string, callback: (value: T) => void) {
  const listener = (event: Event) => callback((event as CustomEvent<T>).detail);
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

export function emit(name: string, detail?: unknown) { window.dispatchEvent(new CustomEvent(name, { detail })); }
