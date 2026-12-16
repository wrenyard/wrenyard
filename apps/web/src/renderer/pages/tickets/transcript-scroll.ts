type ScrollPosition = { scrollTop: number; scrollHeight: number };

export function isNearBottom({ scrollTop, scrollHeight, clientHeight }: ScrollPosition & { clientHeight: number }, threshold = 48): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

export function anchorAfterPrepend(before: ScrollPosition, nextScrollHeight: number): number {
  return before.scrollTop + nextScrollHeight - before.scrollHeight;
}
