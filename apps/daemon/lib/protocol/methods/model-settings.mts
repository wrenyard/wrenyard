import { REASONING_EFFORTS } from '@wrenyard/models'
import { MODEL_CONFIG_SLOTS } from '@wrenyard/protocol'

const choiceProperties = {
  model: { type: 'string', pattern: '\\S' },
  reasoningEffort: { enum: REASONING_EFFORTS },
  vision: { type: 'boolean' },
}
const choiceSchema = { type: 'object', required: ['model'], properties: choiceProperties, additionalProperties: false }
const effectiveChoiceSchema = { ...choiceSchema, required: ['model', 'reasoningEffort'] }
const effectiveSlotSchema = {
  type: 'object', required: ['source', 'primary'], additionalProperties: false,
  properties: {
    source: { enum: MODEL_CONFIG_SLOTS },
    primary: effectiveChoiceSchema,
  },
}

export const modelSettingsGetSchema = { type: 'object', additionalProperties: false }
export const modelSettingsSetSchema = {
  type: 'object', required: ['models'], additionalProperties: false,
  properties: {
    models: { type: 'object', properties: Object.fromEntries(MODEL_CONFIG_SLOTS.map(slot => [slot, choiceSchema])) },
  },
}
const availableModelSchema = {
  type: 'object',
  required: ['id', 'displayName'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1 },
    displayName: { type: 'string', minLength: 1 },
  },
}

export const modelSettingsResultSchema = {
  type: 'object', required: ['slots', 'effective', 'availableModels'], additionalProperties: false,
  properties: {
    slots: { type: 'object' },
    effective: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(MODEL_CONFIG_SLOTS.map(slot => [slot, effectiveSlotSchema])),
    },
    availableModels: { type: 'array', items: availableModelSchema },
  },
}
