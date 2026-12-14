import type { ModelPlatform, ModelProvider } from '../types/modelConfig.js';

export const ANTHROPIC_VERSION = '2023-06-01';

export function getModelProvider(platform: Pick<ModelPlatform, 'apiBase' | 'provider'>): ModelProvider {
  if (platform.provider) return platform.provider;
  return platform.apiBase.includes('anthropic.com') ? 'anthropic' : 'openai';
}

export function buildModelListRequest(platform: Pick<ModelPlatform, 'apiBase' | 'apiKey' | 'provider'>): {
  url: string;
  headers: Record<string, string>;
} {
  const provider = getModelProvider(platform);
  const url = `${platform.apiBase.replace(/\/+$/, '')}/models`;
  if (provider === 'anthropic') {
    return {
      url,
      headers: {
        'x-api-key': platform.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
    };
  }
  return {
    url,
    headers: { Authorization: `Bearer ${platform.apiKey}` },
  };
}
