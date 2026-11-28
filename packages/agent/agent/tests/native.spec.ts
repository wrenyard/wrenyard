/** Contract tests for @wrenyard/agent native truncation and run-home families (2026-11-28-architecture-entropy-governance.md). */
import { describe, expect, it } from 'vitest';
import { OWNED_RUN_HOME_FAMILIES, truncateHead, truncateTail } from '../src/native.ts';

describe('truncateHead and truncateTail', () => {
  it('returns empty string when maxBytes is zero or negative', () => {
    expect(truncateHead('hello', 0)).toBe('');
    expect(truncateTail('hello', 0)).toBe('');
    expect(truncateHead('hello', -5)).toBe('');
    expect(truncateTail('hello', -5)).toBe('');
  });

  it('enforces UTF-8 byte bounds on large ASCII and multibyte CJK/emoji strings', () => {
    const ascii = 'a'.repeat(10_000);
    expect(Buffer.byteLength(truncateHead(ascii, 2048), 'utf8')).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(truncateTail(ascii, 4096), 'utf8')).toBeLessThanOrEqual(4096);

    const cjkEmoji = '你好🚀世界'.repeat(1500);
    const head = truncateHead(cjkEmoji, 2048);
    const tail = truncateTail(cjkEmoji, 4096);
    expect(Buffer.byteLength(head, 'utf8')).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(4096);
    expect(head.includes('\uFFFD')).toBe(false);
    expect(tail.includes('\uFFFD')).toBe(false);
  });
});

describe('OWNED_RUN_HOME_FAMILIES', () => {
  it('includes all five isolated client families', () => {
    expect([...OWNED_RUN_HOME_FAMILIES]).toEqual(['opencode', 'codebuddy', 'pi', 'grok', 'kimi']);
  });
});
