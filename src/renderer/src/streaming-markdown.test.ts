import assert from 'node:assert/strict'
import { test } from 'node:test'
import { splitStreamingMarkdown } from './streaming-markdown'

const ANSWER = [
  '## 1. Tipos estritos',
  '',
  'Ative `strict` no tsconfig.',
  'Ele pega erros cedo.',
  '',
  '| Opção | Efeito |',
  '|---|---|',
  '| strict | tudo |',
  '',
  '```ts',
  'function f(x: number) {',
  '',
  '}',
  '```',
  'Depois do código.',
  '',
  '1. primeiro',
  '',
  '2. segundo',
  '   ```bash',
  '   npm test',
  '',
  '   npm run lint',
  '   ```',
  '',
  '$$',
  'a + b',
  '',
  'c',
  '$$',
  '',
  'Fim.',
  '',
].join('\n')

function joined(parts: ReturnType<typeof splitStreamingMarkdown>, fenceLine = ''): string {
  return parts.blocks.join('') + parts.tail + (parts.openFence ? fenceLine + parts.openFence.code : '')
}

test('finished blocks never change while the answer grows', () => {
  const full = splitStreamingMarkdown(ANSWER)
  for (let length = 0; length <= ANSWER.length; length++) {
    const parts = splitStreamingMarkdown(ANSWER.slice(0, length))
    assert.deepEqual(parts.blocks, full.blocks.slice(0, parts.blocks.length), `prefix ${length}`)
  }
})

test('blocks end at fences and at blank lines before a new top-level block, never inside lists, code or math', () => {
  assert.deepEqual(splitStreamingMarkdown(ANSWER).blocks, [
    '## 1. Tipos estritos\n\n',
    'Ative `strict` no tsconfig.\nEle pega erros cedo.\n\n',
    '| Opção | Efeito |\n|---|---|\n| strict | tudo |\n\n',
    '```ts\nfunction f(x: number) {\n\n}\n```\n',
    'Depois do código.\n\n1. primeiro\n\n2. segundo\n   ```bash\n   npm test\n\n   npm run lint\n   ```\n\n',
    '$$\na + b\n\nc\n$$\n\n',
  ])
})

test('a fence still being written is kept apart, with its language', () => {
  const text = 'Exemplo:\n\n```ts\nconst a = 1\nconst b'
  const parts = splitStreamingMarkdown(text)
  assert.deepEqual(parts.blocks, ['Exemplo:\n\n'])
  assert.equal(parts.tail, '')
  assert.deepEqual(parts.openFence, { lang: 'ts', code: 'const a = 1\nconst b' })
  assert.equal(joined(parts, '```ts\n'), text)
})

test('a fence closes only with the same marker, at least as long', () => {
  const parts = splitStreamingMarkdown('````md\n```\ninner\n```\n')
  assert.deepEqual(parts.openFence, { lang: 'md', code: '```\ninner\n```\n' })
})

test('the line still being written decides nothing', () => {
  const parts = splitStreamingMarkdown('Um.\n\n- ite')
  assert.deepEqual(parts.blocks, [])
  assert.equal(parts.tail, 'Um.\n\n- ite')
})

test('an answer with a reference definition stays whole', () => {
  const text = 'Veja [a doc][d].\n\nOutro parágrafo.\n\n[d]: https://example.com\n'
  assert.deepEqual(splitStreamingMarkdown(text), { blocks: [], tail: text, openFence: null })
})
