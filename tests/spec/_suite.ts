import { describe, it, type ExpectStatic } from 'vitest'

export interface SpecItem<TData = Record<string, unknown>> {
  readonly kind: 'example' | 'property'
  readonly id: string
  readonly desc: string
  readonly data: TData
}
export interface SpecRule<TData = Record<string, unknown>> {
  readonly id: string
  readonly desc: string
  readonly items: readonly SpecItem<TData>[]
}
export interface SpecFeature<TData = Record<string, unknown>> {
  readonly title: string
  readonly rules: readonly SpecRule<TData>[]
}
export interface SpecDefinition<TData = Record<string, unknown>> {
  readonly name: string
  readonly requireItemIds?: boolean
  readonly timeoutMs?: number
  readonly features: readonly SpecFeature<TData>[]
}
export type SpecVerifier<TData = Record<string, unknown>> = (data: TData, tag: string, expect: ExpectStatic) => void | Promise<void>
export const feature = <T = Record<string, unknown>>(title: string, rules: readonly SpecRule<T>[]): SpecFeature<T> => ({ title, rules })
export const rule = <T = Record<string, unknown>>(id: string, desc: string, items: readonly SpecItem<T>[]): SpecRule<T> => ({ id, desc, items })
export const example = <T = Record<string, unknown>>(id: string, desc: string, data: T = {} as T): SpecItem<T> => ({ kind: 'example', id, desc, data })
export const property = <T = Record<string, unknown>>(id: string, desc: string, data: T = {} as T): SpecItem<T> => ({ kind: 'property', id, desc, data })

type Verifiers<T> = Readonly<Record<string, SpecVerifier<T>>>
function inspectSpec<T>(spec: SpecDefinition<T>, verifiers: Verifiers<T>) {
  const problems: string[] = []
  const targets = new Set<string>()
  const rules = new Set<string>()
  const cases: { id: string, tag: string, item: SpecItem<T>, verify?: SpecVerifier<T> }[] = []
  if (!spec.name.trim()) problems.push('Empty suite name')
  if (!spec.features.length) problems.push('Suite has no features')
  for (const feature of spec.features) {
    if (!feature.title.trim()) problems.push('Empty feature title')
    if (!feature.rules.length) problems.push(`Feature has no rules: ${feature.title}`)
    for (const rule of feature.rules) {
      if (!rule.id.trim()) problems.push(`Empty rule id: ${feature.title}`)
      if (!rule.desc.trim()) problems.push(`Empty rule description: ${rule.id}`)
      if (!rule.items.length) problems.push(`Rule has no items: ${rule.id}`)
      if (rules.has(rule.id)) problems.push(`[DUPLICATE RULE] ${rule.id}`)
      rules.add(rule.id)
      for (const item of rule.items) {
        const id = spec.requireItemIds ? item.id : item.id || rule.id
        const key = `verify_${id}`
        if (!item.desc.trim()) problems.push(`Empty item description: ${id}`)
        if (!id.trim()) problems.push(`Empty item target: ${rule.id}`)
        if (targets.has(key)) problems.push(`[DUPLICATE] ${id}`)
        targets.add(key)
        const verify = Object.hasOwn(verifiers, key) && typeof verifiers[key] === 'function' ? verifiers[key] : undefined
        if (!verify) problems.push(`[UNIMPLEMENTED] ${id}`)
        cases.push({ id, tag: `${feature.title} / ${rule.id} / ${item.desc}`, item, verify })
      }
    }
  }
  for (const key of Object.keys(verifiers)) {
    if (!key.startsWith('verify_')) problems.push(`Invalid verifier name: ${key}`)
    else if (!targets.has(key)) problems.push(`[ORPHAN] ${key}`)
  }
  return { problems, cases }
}
export function collectSpecProblems<T>(spec: SpecDefinition<T>, verifiers: Verifiers<T>): string[] {
  return inspectSpec(spec, verifiers).problems
}
export function defineSpecSuite<TData = Record<string, unknown>>(spec: SpecDefinition<TData>, verifiers: Verifiers<TData>, parallelCaseIds: readonly string[] = []): void {
  const { problems, cases } = inspectSpec(spec, verifiers)
  const registerCase = (test: typeof it.concurrent, { id, tag, item, verify }: typeof cases[number]) => {
    test(`[${id}] ${item.desc}`, async ({ expect }) => {
      if (!verify) throw new Error(`[UNIMPLEMENTED] ${id}`)
      await verify(item.data, tag, expect)
    }, spec.timeoutMs ?? 60_000)
  }
  describe(spec.name, () => {
    it('[SPEC CONTRACT] zero unimplemented & zero orphan verifiers', () => {
      console.info(`[SPEC] ${spec.name}: ${cases.filter(entry => entry.verify).length}/${cases.length} verified`)
      if (problems.length) throw new Error(problems.join('\n'))
    })
    if (!parallelCaseIds.length) {
      for (const entry of cases) registerCase(it, entry)
      return
    }
    const parallelCases = cases.filter(({ id }) => parallelCaseIds.includes(id))
    for (const entry of parallelCases) registerCase(it.concurrent, entry)
    describe.concurrent('Sequential cases', () => {
      for (const entry of cases) {
        if (!parallelCases.includes(entry)) registerCase(it.sequential, entry)
      }
    })
  })
}
