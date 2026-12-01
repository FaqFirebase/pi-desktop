import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isContinueShortcut, isHiddenUserMessage, latestTurnStopped, PI_CONTINUE_PROMPT } from './continue-turn'

test('only a lone dot or c is a continue shortcut', () => {
  assert.equal(isContinueShortcut('.'), true)
  assert.equal(isContinueShortcut(' c \n'), true)
  assert.equal(isContinueShortcut('C'), false)
  assert.equal(isContinueShortcut('..'), false)
  assert.equal(isContinueShortcut('c please'), false)
})

test('hides the Pi continue prompt and synthetic messages only', () => {
  assert.equal(isHiddenUserMessage({}, PI_CONTINUE_PROMPT), true)
  assert.equal(isHiddenUserMessage({ synthetic: true }, 'anything'), true)
  assert.equal(isHiddenUserMessage({ synthetic: false }, 'continue'), false)
})

test('only a stopped latest answer counts as stopped', () => {
  assert.equal(latestTurnStopped([]), false)
  assert.equal(latestTurnStopped([{ role: 'user' }, { role: 'assistant', stopped: true }, { role: 'system' }]), true)
  assert.equal(latestTurnStopped([{ role: 'assistant', stopped: true }, { role: 'toolResult' }]), true)
  assert.equal(latestTurnStopped([{ role: 'assistant', stopped: true }, { role: 'user' }, { role: 'assistant' }]), false)
  // a continue adds no user message: the answer it got replaces the stopped one
  assert.equal(latestTurnStopped([{ role: 'user' }, { role: 'assistant', stopped: true }, { role: 'assistant' }]), false)
})
