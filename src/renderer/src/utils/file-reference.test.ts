import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isImagePath, parseFileReference } from './file-reference'

test('parseFileReference reads relative names and absolute paths', () => {
  assert.deepEqual(parseFileReference('src/app.ts'), { absolutePath: null })
  assert.deepEqual(parseFileReference(' index.html '), { absolutePath: null })
  assert.deepEqual(parseFileReference('/opt/demo/package.json'), { absolutePath: '/opt/demo/package.json' })
  assert.deepEqual(parseFileReference('C:\\dev\\app\\a.ts'), { absolutePath: 'C:/dev/app/a.ts' })
})

test('parseFileReference accepts spaces inside the names of an absolute path', () => {
  assert.deepEqual(
    parseFileReference('/home/me/App Test/app.js'),
    { absolutePath: '/home/me/App Test/app.js' }
  )
  assert.deepEqual(
    parseFileReference('C:\\Users\\me\\My Project\\read me.md'),
    { absolutePath: 'C:/Users/me/My Project/read me.md' }
  )
})

test('parseFileReference rejects a relative name with a space and command-like text', () => {
  assert.equal(parseFileReference('read me.md'), null)
  assert.equal(parseFileReference('/usr/bin/node -e x.js'), null)
  assert.equal(parseFileReference('/home/me/ a.ts'), null)
  assert.equal(parseFileReference('/home/me /a.ts'), null)
  assert.equal(parseFileReference('/home/me/a  b.ts'), null)
})

test('parseFileReference rejects code, URLs and unknown extensions', () => {
  assert.equal(parseFileReference('foo(bar.ts)'), null)
  assert.equal(parseFileReference('https://example.com/a.js'), null)
  assert.equal(parseFileReference('1.2.3'), null)
  assert.equal(parseFileReference('e.g'), null)
  assert.equal(parseFileReference(''), null)
})

test('isImagePath matches image extensions in any case', () => {
  assert.equal(isImagePath('logo.PNG'), true)
  assert.equal(isImagePath('logo.svg'), true)
  assert.equal(isImagePath('app.ts'), false)
})
