import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import parakeetPatch from './patch-parakeet-tokenizer.js'

const {
  PATCHED_PARAKEET_VERSION,
  TOKENIZER_RELATIVE_PATH,
  patchParakeetTokenizer,
  readInstalledParakeetVersion,
  removeSpaceStripping,
} = parakeetPatch

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const SPACE_STRIPPING_LINE =
  "    text = text.replace(/\\s+(?=[^\\w\\s])/g, '');  // Remove space before punctuation"
const KEPT_LINES = ["    text = text.replace(/^\\s+/, '');", "    text = text.replace(/\\s+/g, ' ');"]
const ignoreLog = (): void => {}

test('installed parakeet.js is the version the patch was written for', () => {
  assert.equal(
    readInstalledParakeetVersion(REPO_ROOT),
    PATCHED_PARAKEET_VERSION,
    'parakeet.js changed version. If the new tokenizer no longer strips spaces ' +
      'before non-Latin words (upstream fix e4fb358), delete ' +
      'scripts/patch-parakeet-tokenizer.js, this test and its call in ' +
      'scripts/postinstall.js. Otherwise set PATCHED_PARAKEET_VERSION.',
  )
})

test('installed tokenizer keeps spaces before Cyrillic words', async () => {
  const tokenizerUrl = pathToFileURL(path.join(REPO_ROOT, TOKENIZER_RELATIVE_PATH)).href
  const { ParakeetTokenizer } = await import(tokenizerUrl)
  const vocabulary = ['<blk>', '▁Проверка', '▁голосового', '▁ввода', '.', '▁Один', ',', '▁Hello', '▁Энди']
  const tokenizer = new ParakeetTokenizer(vocabulary)
  const allTokenIds = vocabulary.map((_, id) => id)

  assert.equal(tokenizer.decode(allTokenIds), 'Проверка голосового ввода. Один, Hello Энди')
})

test('removeSpaceStripping drops only the space-stripping line', () => {
  const source = [KEPT_LINES[0], SPACE_STRIPPING_LINE, KEPT_LINES[1]].join('\n')

  assert.equal(removeSpaceStripping(source), KEPT_LINES.join('\n'))
})

test('removeSpaceStripping keeps CRLF line endings', () => {
  const source = [KEPT_LINES[0], SPACE_STRIPPING_LINE, KEPT_LINES[1]].join('\r\n')

  assert.equal(removeSpaceStripping(source), KEPT_LINES.join('\r\n'))
})

test('removeSpaceStripping leaves patched source unchanged', () => {
  const source = KEPT_LINES.join('\n')

  assert.equal(removeSpaceStripping(source), source)
})

test('patchParakeetTokenizer rewrites the tokenizer file once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-patch-'))
  try {
    const tokenizerPath = path.join(root, TOKENIZER_RELATIVE_PATH)
    fs.mkdirSync(path.dirname(tokenizerPath), { recursive: true })
    fs.writeFileSync(
      path.join(path.dirname(path.dirname(tokenizerPath)), 'package.json'),
      JSON.stringify({ version: PATCHED_PARAKEET_VERSION }),
    )
    fs.writeFileSync(tokenizerPath, [KEPT_LINES[0], SPACE_STRIPPING_LINE, KEPT_LINES[1]].join('\n'))
    const messages: string[] = []

    patchParakeetTokenizer(root, (message: string) => messages.push(message))
    patchParakeetTokenizer(root, (message: string) => messages.push(message))

    assert.equal(fs.readFileSync(tokenizerPath, 'utf8'), KEPT_LINES.join('\n'))
    assert.match(messages[0], /patched/)
    assert.match(messages[1], /already keeps spaces/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('patchParakeetTokenizer skips a missing parakeet.js install', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parakeet-patch-'))
  try {
    assert.doesNotThrow(() => patchParakeetTokenizer(root, ignoreLog))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
