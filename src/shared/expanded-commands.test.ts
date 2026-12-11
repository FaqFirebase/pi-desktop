import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expandsAsPromptTemplate, normalizeSkillCommand, skillCommandText } from './expanded-commands'

const SKILL_BODY = '<skill name="review" location="/skills/review/SKILL.md">\nReferences are relative to /skills/review.\n\nReview the diff.\n</skill>'

test('a skill block reads back as the command the user typed', () => {
  assert.equal(skillCommandText(SKILL_BODY), '/skill:review')
  assert.equal(skillCommandText(`${SKILL_BODY}\n\n  check the tests `), '/skill:review check the tests')
  assert.equal(skillCommandText('plain text'), null)
  assert.equal(skillCommandText(`${SKILL_BODY} and more`), null)
})

test('a typed /skill: command normalizes the way Pi reads its arguments', () => {
  assert.equal(normalizeSkillCommand('/skill:review   check the tests '), '/skill:review check the tests')
  assert.equal(normalizeSkillCommand('/skill:review '), '/skill:review')
  assert.equal(normalizeSkillCommand('/skill:review'), '/skill:review')
  assert.equal(normalizeSkillCommand('hello  there '), 'hello  there ')
})

test('only a known prompt template expands', () => {
  const commands = [
    { name: 'fix-lint', description: '', source: 'prompt' },
    { name: 'short-hello', description: '', source: 'file' },
    { name: 'deploy', description: '', source: 'extension' },
  ]
  assert.equal(expandsAsPromptTemplate('/fix-lint src', commands), true)
  assert.equal(expandsAsPromptTemplate('/short-hello cats', commands), true)
  assert.equal(expandsAsPromptTemplate('/fix-lint', commands), true)
  assert.equal(expandsAsPromptTemplate('/deploy now', commands), false)
  assert.equal(expandsAsPromptTemplate('fix-lint src', commands), false)
  assert.equal(expandsAsPromptTemplate('/fix-lintx', commands), false)
})
