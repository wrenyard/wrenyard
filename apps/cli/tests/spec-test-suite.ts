import { defineSpecSuite as registerSpecSuite } from '../../../tests/spec/_suite.ts'
import type { SpecVerifier as SharedVerifier } from '../../../tests/spec/_suite.ts'

export interface SpecItem<TData extends Record<string, unknown> = Record<string, unknown>> {
  readonly kind: 'example' | 'property'
  readonly id: string
  readonly title: string
  readonly data: TData
}

export interface SpecRule {
  readonly id: string
  readonly rule: string
  readonly items: readonly SpecItem[]
}

export interface SpecFeature {
  readonly feature: string
  readonly rules: readonly SpecRule[]
}

export type SpecVerifier<TData extends Record<string, unknown> = Record<string, unknown>> = SharedVerifier<TData>
export type SpecVerifierMap = Readonly<Record<string, SpecVerifier>>

export function feature(title: string, rules: readonly SpecRule[]): SpecFeature {
  return { feature: title, rules }
}

export function rule(id: string, description: string, items: readonly SpecItem[]): SpecRule {
  return { id, rule: description, items }
}

export function example<TData extends Record<string, unknown> = Record<string, unknown>>(
  id: string,
  title: string,
  data: TData = {} as TData,
): SpecItem<TData> {
  return { kind: 'example', id, title, data }
}

export function property<TData extends Record<string, unknown> = Record<string, unknown>>(
  id: string,
  description: string,
  data: TData = {} as TData,
): SpecItem<TData> {
  return { kind: 'property', id, title: description, data }
}

export function defineSpecSuite(suiteName: string, features: readonly SpecFeature[], verifiers: SpecVerifierMap): void {
  registerSpecSuite({
    name: suiteName,
    requireItemIds: true,
    features: features.map(({ feature: title, rules }) => ({
      title,
      rules: rules.map(({ id, rule: desc, items }) => ({
        id,
        desc,
        items: items.map(({ title: desc, kind, id, data }) => ({ kind, id, desc, data })),
      })),
    })),
  }, verifiers)
}
