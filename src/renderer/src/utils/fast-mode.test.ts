import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fastModeSupported } from './fast-mode'
import type { ModelInfo } from '../../../shared/ipc-contracts'

function model(fields: Partial<ModelInfo>): ModelInfo {
  return {
    id: 'm', name: 'm', api: 'openai-completions', provider: 'custom', baseUrl: '', reasoning: false, input: ['text'],
    contextWindow: 1, maxTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...fields,
  }
}

test('a model without OMP identity keeps the toggle', () => {
  assert.equal(fastModeSupported(null), true)
  assert.equal(fastModeSupported(model({})), true)
})

test('an OpenAI-compatible model of another family has no Fast mode', () => {
  assert.equal(fastModeSupported(model({ provider: 'opencode-go', identity: { class: 'deepseek' } })), false)
})

test('OpenAI, Anthropic and Google models have Fast mode', () => {
  assert.equal(fastModeSupported(model({ provider: 'openai', api: 'openai-responses', identity: { class: 'openai' } })), true)
  assert.equal(fastModeSupported(model({ provider: 'cliproxyapi', api: 'anthropic-messages', identity: { class: 'anthropic' } })), true)
  assert.equal(fastModeSupported(model({ provider: 'google', api: 'google-generative-ai', identity: { class: 'gemini' } })), true)
})

test('an OpenAI-family model behind a compatible API has Fast mode, but not through a proxy OMP excludes', () => {
  assert.equal(fastModeSupported(model({ provider: 'cliproxyapi', identity: { class: 'openai' } })), true)
  assert.equal(fastModeSupported(model({ provider: 'github-copilot', identity: { class: 'openai' } })), false)
})

test('OpenRouter follows the model family', () => {
  assert.equal(fastModeSupported(model({ provider: 'openrouter', identity: { class: 'gemini' } })), true)
  assert.equal(fastModeSupported(model({ provider: 'openrouter', identity: { class: 'deepseek' } })), false)
})

test('a Codex model needs the priority tier when it lists tiers', () => {
  const codex = { provider: 'openai-codex', api: 'openai-codex-responses', identity: { class: 'openai' } }
  assert.equal(fastModeSupported(model({ ...codex, serviceTiers: ['flex'] })), false)
  assert.equal(fastModeSupported(model({ ...codex, serviceTiers: ['priority'] })), true)
  assert.equal(fastModeSupported(model(codex)), true)
})

test('a Devin model needs a priority lane', () => {
  assert.equal(fastModeSupported(model({ api: 'devin-agent', identity: { class: 'devin' } })), false)
  assert.equal(fastModeSupported(model({ api: 'devin-agent', identity: { class: 'devin' }, priorityLane: { id: 'p' } })), true)
})
