// Each query scope keeps the last successful answer from each device. A failure
// advances the read order and freshness without discarding that answer.
export interface ListSnapshot<T> {
  order: number;
  failed: boolean;
  value?: { result: T; read: number; at: number };
}

export class ListSnapshots<T> {
  readonly sources = new Map<string, ListSnapshot<T>>();

  record(key: string, read: number, result?: T) {
    const previous = this.sources.get(key);
    if (previous && previous.order > read) return false;
    this.sources.set(key, { order: read, failed: result === undefined,
      value: result === undefined ? previous?.value : { result, read, at: Date.now() } });
    return true;
  }
}

export interface ListNotice {
  device: string;
  offline: boolean;
  at: number;
}
