import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isFileMenuCandidate, isImagePath, parseFileReference, pickReferencedFile } from './file-reference'

test('bare archive and video names get a file lookup on right-click, not a text preview', () => {
  for (const name of ['build.zip', 'clip.Mp4', 'video.mov', 'release.tar.gz']) {
    assert.equal(parseFileReference(name), null)
    assert.equal(isFileMenuCandidate(name), true)
  }
})

test('right-click can check unusual filenames without making them clickable code', () => {
  for (const name of ['car.rpf', 'out/模型.7z', 'dist/My report (1).XyZ', 'C:\\data\\vídeo final.MP4', 'build/LICENSE']) {
    assert.equal(isFileMenuCandidate(name), true, name)
  }
  for (const name of ['../data.zip', 'a\\..\\b.rpf', 'https://example.org/a.ts', 'file:stream', 'src/', 'x = 5', 'foo()']) {
    assert.equal(isFileMenuCandidate(name), false, name)
  }
})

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

test('parseFileReference rejects code, URLs and unknown bare-name extensions', () => {
  assert.equal(parseFileReference('foo(bar.ts)'), null)
  assert.equal(parseFileReference('https://example.com/a.js'), null)
  assert.equal(parseFileReference('1.2.3'), null)
  assert.equal(parseFileReference('e.g'), null)
  assert.equal(parseFileReference(''), null)
  assert.equal(parseFileReference('car.rpf'), null)
  assert.equal(parseFileReference('notes.nfo'), null)
})

test('parseFileReference reads an absolute path with an unlisted extension', () => {
  assert.deepEqual(
    parseFileReference('C:\\dev\\build\\setup.exe'),
    { absolutePath: 'C:/dev/build/setup.exe' }
  )
  assert.deepEqual(
    parseFileReference('D:/games/packages/weapon.rpf'),
    { absolutePath: 'D:/games/packages/weapon.rpf' }
  )
  assert.deepEqual(
    parseFileReference('C:\\Program Files\\Pi Desktop\\app.asar'),
    { absolutePath: 'C:/Program Files/Pi Desktop/app.asar' }
  )
  // UNC: the two leading backslashes normalize to the share path.
  assert.deepEqual(
    parseFileReference('\\\\nas\\mesh\\body.ytd'),
    { absolutePath: '//nas/mesh/body.ytd' }
  )
})

test('parseFileReference reads a relative path with a separator and an unlisted extension', () => {
  assert.deepEqual(parseFileReference('models/car.rpf'), { absolutePath: null })
  assert.deepEqual(parseFileReference('assets/ui/icon.psd'), { absolutePath: null })
  assert.deepEqual(parseFileReference('src/app.ts'), { absolutePath: null })
  assert.deepEqual(parseFileReference('config/.env'), { absolutePath: null })
  assert.deepEqual(parseFileReference('.github/workflows/build.yml'), { absolutePath: null })
  assert.deepEqual(parseFileReference('dist\\SETUP.EXE'), { absolutePath: null })
})

test('parseFileReference rejects slashed names whose tail is a version or a word', () => {
  assert.equal(parseFileReference('ubuntu/22.04'), null)
  assert.equal(parseFileReference('python/3.12'), null)
  assert.equal(parseFileReference('apps/v1.Deployment'), null)
  assert.equal(parseFileReference('apps/v1.deployment'), null)
  assert.equal(parseFileReference('node_modules/.bin'), null)
})

test('parseFileReference rejects a relative name that starts with a web host', () => {
  assert.equal(parseFileReference('github.com/foo/bar.js'), null)
  assert.equal(parseFileReference('example.org/index.html'), null)
})

test('parseFileReference rejects a rooted path whose tail is a version', () => {
  assert.equal(parseFileReference('/usr/bin/python3.11'), null)
  assert.equal(parseFileReference('/api/v1.2'), null)
  assert.equal(parseFileReference('/opt/node-v20.11.0'), null)
})

test('parseFileReference rejects a rooted path with no extension', () => {
  assert.equal(parseFileReference('C:\\Program Files'), null)
  assert.equal(parseFileReference('/usr/local/bin'), null)
})

test('isImagePath matches image extensions in any case', () => {
  assert.equal(isImagePath('logo.PNG'), true)
  assert.equal(isImagePath('logo.svg'), true)
  assert.equal(isImagePath('app.ts'), false)
})

const hit = (relativePath: string) => ({ relativePath })

test('pickReferencedFile takes the hit at the referenced path', () => {
  const hits = [hit('data.ts'), hit('src/foo/a.ts'), hit('a.ts')]
  assert.equal(pickReferencedFile(hits, 'a.ts'), hits[2])
  assert.equal(pickReferencedFile(hits, 'foo/a.ts'), hits[1])
  assert.equal(pickReferencedFile(hits, './src/foo/a.ts'), hits[1])
  assert.equal(pickReferencedFile(hits, 'src\\foo\\a.ts'), hits[1])
})

test('pickReferencedFile refuses a hit that only shares the basename text', () => {
  assert.equal(pickReferencedFile([hit('data.ts'), hit('bar/a.ts')], 'foo/a.ts'), null)
  assert.equal(pickReferencedFile([hit('data.ts')], 'a.ts'), null)
  assert.equal(pickReferencedFile([hit('lib/schema.ts')], 'a.ts'), null)
})

test('pickReferencedFile prefers the exact case, then accepts another case', () => {
  const hits = [hit('Readme.md'), hit('README.md')]
  assert.equal(pickReferencedFile(hits, 'README.md'), hits[1])
  const otherCase = [hit('src/App.tsx')]
  assert.equal(pickReferencedFile(otherCase, 'app.tsx'), otherCase[0])
})

test('pickReferencedFile reads Windows separators in a hit', () => {
  const hits = [hit('src\\foo\\a.ts')]
  assert.equal(pickReferencedFile(hits, 'foo/a.ts'), hits[0])
})
