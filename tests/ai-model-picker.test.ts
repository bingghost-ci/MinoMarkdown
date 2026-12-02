import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ModelPicker, ProviderPicker } from '../src/app/components/AiDrawer'
import type { DocumentWorkspace } from '../src/app/useDocumentWorkspace'
import { disabledConfig, suggestedModels, type AiConfig } from '../src/features/ai/client'

/** The options of the drawer's model picker for a configuration and a fetched list, by value. */
function options(config: Partial<AiConfig>, fetchedModels: string[] | null = null, picker = ModelPicker): string[] {
  const ai = { config: { ...disabledConfig, enabled: true, consented: true, hasKey: true, ...config }, fetchedModels, busy: false, modelsBusy: false, fetchModels: async () => true, pickModel: async () => true, saveConfig: async () => true }
  const html = renderToStaticMarkup(createElement(picker, { workspace: { ai, t: (text: string) => text } as unknown as DocumentWorkspace }))
  return [...html.matchAll(/<option value="([^"]*)"/g)].map((match) => match[1])
}

describe('the provider and model pickers of the AI drawer', () => {
  it('offers every provider, the user’s own too, and the old custom slot only while it is selected', () => {
    const own = { customProviders: { 'my-gateway': '公司网关' } }
    expect(options({ ...own, provider: 'anthropic' }, null, ProviderPicker)).toEqual(['deepseek', 'openai', 'anthropic', 'my-gateway'])
    expect(options({ ...own, provider: 'custom' }, null, ProviderPicker)).toEqual(['deepseek', 'openai', 'anthropic', 'custom', 'my-gateway'])
  })

  it('offers the provider’s common models and, until a list is fetched, asking the service for all of them', () => {
    expect(options({ provider: 'openai', model: 'gpt-4o-mini' })).toEqual([...suggestedModels.openai, 'fetch models'])
    expect(options({ provider: 'anthropic', model: 'claude-opus-5-5' })).toEqual([...suggestedModels.anthropic, 'fetch models'])
  })

  it('adds the chat models the service listed and keeps a model typed in the settings', () => {
    expect(options({ provider: 'openai', model: 'ft:gpt-4o:org/mine' }, ['gpt-4o', 'gpt-7', 'text-embedding-3-small'])).toEqual(['ft:gpt-4o:org/mine', ...suggestedModels.openai, 'gpt-7'])
  })

  it('does not offer fetching without a key or before consent', () => {
    expect(options({ provider: 'openai', model: 'gpt-4o', hasKey: false })).not.toContain('fetch models')
    expect(options({ provider: 'openai', model: 'gpt-4o', consented: false })).not.toContain('fetch models')
  })
})
