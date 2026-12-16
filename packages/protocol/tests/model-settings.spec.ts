import { expect, expectTypeOf, it } from 'vitest'
import { MODEL_CONFIG_SLOTS, type ModelConfigSlot, type ModelSettingsMethods } from '../src/model-settings.ts'

// Single-model settings decision (2026-12-12).
it('exposes one model choice for each of the five slots on config.models.set', () => {
  type SetModels = ModelSettingsMethods['config.models.set']
  type Input = NonNullable<SetModels['params']['models'][ModelConfigSlot]>
  type Effective = NonNullable<SetModels['result']['effective'][ModelConfigSlot]>

  expect(MODEL_CONFIG_SLOTS).toEqual(['default', 'worker', 'reviewer', 'planner', 'bots'])
  expectTypeOf<keyof Input>().toEqualTypeOf<'model' | 'reasoningEffort' | 'vision'>()
  expectTypeOf<keyof Effective>().toEqualTypeOf<'source' | 'primary'>()
  expectTypeOf<keyof Effective['primary']>().toEqualTypeOf<keyof Input>()
})
