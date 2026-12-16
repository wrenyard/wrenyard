import { describe, expect, it } from 'vitest';
import { parseModelRef } from '../src/index.ts';

describe('parseModelRef', () => {
  it('accepts bare and provider-qualified model ids without catalog lookup', () => {
    expect(parseModelRef('model-1')).toEqual({ model: 'model-1' });
    expect(parseModelRef('example/model-1')).toEqual({ provider: 'example', model: 'model-1' });
    expect(parseModelRef('example/org/model')).toEqual({ provider: 'example', model: 'org/model' });
  });

  it.each(['model:cc', 'example/model:cc', '', '/model', 'example/', 'a//b', ' model'])('rejects %j', (input) => {
    expect(() => parseModelRef(input)).toThrow(/Invalid model reference/);
  });
});
