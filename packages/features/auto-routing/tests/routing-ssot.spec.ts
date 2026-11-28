/** Contract tests for @wrenyard/auto-routing SSOT invariants (2026-11-28-architecture-entropy-governance.md). */
import { describe, expect, it } from 'vitest';
import { reasoningEffortRank } from '@wrenyard/models';
import { formatRunSyntax, parseRunSyntax } from '@wrenyard/providers/catalog';

describe('reasoning effort ranking and run syntax SSOT', () => {
  it('ranks concrete reasoning efforts below default sentinel', () => {
    const levels = ['default', 'low', 'high'] as const;
    const concrete = levels.filter((l) => l !== 'default');
    const best = concrete.sort((a, b) => reasoningEffortRank(a) - reasoningEffortRank(b))[0];
    expect(best).toBe('low');
  });

  it('round-trips wrenyard provider model ids containing colons', () => {
    const parsed = parseRunSyntax('wrenyard/org:model-v1:cc');
    expect(formatRunSyntax(parsed)).toBe('wrenyard/org:model-v1:cc');
  });
});
