import { expect, it } from 'vitest'
import { collectSpecProblems, example, feature, property, rule } from './_suite.ts'

it('reports missing, orphan, duplicate and misnamed verifiers together, including inherited rule targets', () => {
  const spec = { name: 'contract', features: [feature('Mapping', [rule('R', 'Map items', [
    example('', 'Use the rule id'), property('R', 'Collides with the inherited id'),
  ])])] }
  const unused = () => { throw new Error('Inspecting the contract must never run a verifier') }
  expect(collectSpecProblems(spec, { verify_extra: unused, other: unused })).toEqual([
    '[UNIMPLEMENTED] R', '[DUPLICATE] R', '[UNIMPLEMENTED] R', '[ORPHAN] verify_extra', 'Invalid verifier name: other',
  ])
})

it('rejects empty fields and collections even when every item has a verifier', () => {
  const spec = { name: 'structure', features: [feature(' ', []), feature('Fields', [
    rule('', ' ', []), rule('R', 'Has items', [example('', ' ')]),
  ])] }
  expect(collectSpecProblems(spec, { verify_R: () => {} })).toEqual([
    'Empty feature title', 'Feature has no rules:  ', 'Empty rule id: Fields',
    'Empty rule description: ', 'Rule has no items: ', 'Empty item description: R',
  ])
})
