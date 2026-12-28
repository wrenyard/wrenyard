import { REASONING_EFFORTS } from '@wrenyard/models'
import { MODEL_CONFIG_SLOTS, SELECTABLE_THINKING_LEVELS, slotAllowsAcp } from '@wrenyard/protocol'

// Reject blank values and ambiguous default ids (`<client>:default`, `default`, `pi-default`, legacy `acp:<client>/default`).
const NON_DEFAULT_LOOKAHEAD = '(?!(?:[A-Za-z0-9][A-Za-z0-9_-]*:)?[Dd][Ee][Ff][Aa][Uu][Ll][Tt](?::[^:]+)?$)(?![Pp][Ii]-[Dd][Ee][Ff][Aa][Uu][Ll][Tt](?::[^:]+)?$)(?![Aa][Cc][Pp]:[^/]+/[Dd][Ee][Ff][Aa][Uu][Ll][Tt](?::[^:]+)?$)'
const NON_DEFAULT_MODEL_PATTERN = `^${NON_DEFAULT_LOOKAHEAD}\\S+$`
// A Pi-only slot accepts canonical `pi:<model>` or legacy unprefixed Pi ids, never non-Pi client prefixes or vague default ids.
const PI_ONLY_MODEL_PATTERN = `^${NON_DEFAULT_LOOKAHEAD}(?:[Pp][Ii]:\\S+|[^:\\s/]+(?:/\\S+)?)$`

const choiceProperties = {
  model: { type: 'string', pattern: NON_DEFAULT_MODEL_PATTERN },
  reasoningEffort: { enum: REASONING_EFFORTS },
  vision: { type: 'boolean' },
}
const piOnlyChoiceSchema = {
  type: 'object', required: ['model'], additionalProperties: false,
  properties: { ...choiceProperties, model: { type: 'string', pattern: PI_ONLY_MODEL_PATTERN } },
}
const acpChoiceSchema = {
  type: 'object', required: ['model'], additionalProperties: false,
  properties: { ...choiceProperties, fallbacks: { type: 'array', items: { type: 'string', pattern: NON_DEFAULT_MODEL_PATTERN }, maxItems: 16 } },
}
const effectiveChoiceSchema = {
  type: 'object', required: ['model', 'reasoningEffort'], additionalProperties: false,
  properties: {
    model: { type: 'string', pattern: '\\S' },
    reasoningEffort: { enum: REASONING_EFFORTS },
    vision: { type: 'boolean' },
    fallbacks: { type: 'array', items: { type: 'string', pattern: '\\S' }, maxItems: 16 },
  },
}
const effectiveSlotSchema = {
  type: 'object', required: ['source', 'primary'], additionalProperties: false,
  properties: {
    source: { enum: MODEL_CONFIG_SLOTS },
    primary: effectiveChoiceSchema,
  },
}
const choiceSchemaFor = (slot: (typeof MODEL_CONFIG_SLOTS)[number]) => slotAllowsAcp(slot) ? acpChoiceSchema : piOnlyChoiceSchema

export const modelSettingsGetSchema = { type: 'object', properties: { refresh: { type: 'boolean' } }, additionalProperties: false }
export const modelSettingsSetSchema = {
  type: 'object', required: ['models'], additionalProperties: false,
  properties: {
    models: { type: 'object', properties: Object.fromEntries(MODEL_CONFIG_SLOTS.map(slot => [slot, choiceSchemaFor(slot)])) },
  },
}
const availableModelSchema = {
  type: 'object',
  required: ['id', 'displayName'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1 },
    displayName: { type: 'string', minLength: 1 },
    client: { type: 'string', minLength: 1 },
    source: { enum: ['pi', 'acp'] },
    reasoningEfforts: { type: 'array', uniqueItems: true, items: { enum: SELECTABLE_THINKING_LEVELS } },
  },
}
const acpClientSchema = {
  type: 'object', required: ['id', 'displayName', 'available', 'modelsCount'], additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1 },
    displayName: { type: 'string', minLength: 1 },
    available: { type: 'boolean' },
    modelsCount: { type: 'integer', minimum: 0 },
  },
}

export const modelSettingsResultSchema = {
  type: 'object', required: ['slots', 'effective', 'piReady', 'piStatus', 'availableModels'], additionalProperties: false,
  properties: {
    slots: { type: 'object' },
    effective: {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(MODEL_CONFIG_SLOTS.map(slot => [slot, effectiveSlotSchema])),
    },
    piReady: { type: 'boolean' },
    piStatus: { enum: ['ready', 'pi_missing', 'no_auth', 'probe_failed'] },
    piDefaultModel: { type: 'string' },
    availableModels: { type: 'array', items: availableModelSchema },
    acpClients: { type: 'array', items: acpClientSchema },
    refreshing: { type: 'boolean' },
  },
}
