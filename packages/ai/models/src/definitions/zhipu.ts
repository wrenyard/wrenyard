import { defineModel } from './define.ts';

export const zhipuModels = [
  defineModel('glm-5.4', 'GLM 5.4', {
    intelligence: 'high',
    capabilities: ['text', 'image'],
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    pricing: [0.26, 1.4, 4.4],
    speed: 115,
  }, { lab: 'zhipu', family: 'glm-5.4' }),
  defineModel('glm-5.3', 'GLM 5.3', {
    intelligence: 'mid',
    capabilities: ['text'],
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    pricing: [0.26, 1.4, 4.4],
    speed: 64,
  }, { lab: 'zhipu', family: 'glm-5.3' }),
  defineModel('glm-5.3-flash', 'GLM 5.3 Flash', {
    intelligence: 'low',
    capabilities: ['text'],
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    pricing: [0.03, 0.15, 0.5],
    speed: 73,
  }, { lab: 'zhipu', family: 'glm-5.3' }),
  defineModel('glm-5.2', 'GLM 5.2', {
    intelligence: 'mid',
    capabilities: ['text'],
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    pricing: [0.26, 1.4, 4.4],
    speed: 63,
  }, { lab: 'zhipu', family: 'glm-5.2' }),
];
