/**
 * TEMPORARY PATCH for parakeet.js (issue #172). Remove when npm ships the fix.
 *
 * parakeet.js 1.4.4 cleans each transcript with
 * `text.replace(/\s+(?=[^\w\s])/g, '')`. JavaScript's `\w` matches only
 * ASCII letters, so the space before every Cyrillic, Greek, CJK or other
 * non-Latin word is deleted ("Проверка голосового" -> "Проверкаголосового").
 *
 * Upstream removed that line in ysdede/parakeet.js commit e4fb358
 * (2026-05-25), but the newest npm release is still 1.4.4. This script
 * deletes the line from node_modules on every install.
 *
 * How to remove this patch: when parakeet.js changes version,
 * scripts/patch-parakeet-tokenizer.test.ts fails on purpose. If the new
 * version no longer has the line, delete this file, its test, and the call
 * in scripts/postinstall.js. If it still has the line, set
 * PATCHED_PARAKEET_VERSION to the new version.
 */

const fs = require('fs')
const path = require('path')

const PATCHED_PARAKEET_VERSION = '1.4.4'
const PARAKEET_PACKAGE_DIR = path.join('node_modules', 'parakeet.js')
const TOKENIZER_RELATIVE_PATH = path.join(PARAKEET_PACKAGE_DIR, 'src', 'tokenizer.js')
const PACKAGE_JSON_RELATIVE_PATH = path.join(PARAKEET_PACKAGE_DIR, 'package.json')
const SPACE_STRIPPING_STATEMENT = "text = text.replace(/\\s+(?=[^\\w\\s])/g, '');"
const LINE_SEPARATOR = '\n'

/** Returns the tokenizer source without the line that strips non-Latin spaces. */
function removeSpaceStripping(source) {
  return source
    .split(LINE_SEPARATOR)
    .filter((line) => !line.trimStart().startsWith(SPACE_STRIPPING_STATEMENT))
    .join(LINE_SEPARATOR)
}

function readInstalledParakeetVersion(root) {
  const packageJsonPath = path.join(root, PACKAGE_JSON_RELATIVE_PATH)
  return JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')).version
}

/** Applies the patch to the parakeet.js install under `root`. */
function patchParakeetTokenizer(root, log) {
  const tokenizerPath = path.join(root, TOKENIZER_RELATIVE_PATH)
  if (!fs.existsSync(tokenizerPath)) {
    log('parakeet.js tokenizer not found, patch skipped')
    return
  }

  const installedVersion = readInstalledParakeetVersion(root)
  if (installedVersion !== PATCHED_PARAKEET_VERSION) {
    log(
      `parakeet.js is ${installedVersion}, patch was written for ${PATCHED_PARAKEET_VERSION}: ` +
        'check if scripts/patch-parakeet-tokenizer.js is still needed',
    )
  }

  const source = fs.readFileSync(tokenizerPath, 'utf8')
  const patched = removeSpaceStripping(source)
  if (patched === source) {
    log('parakeet.js tokenizer already keeps spaces before non-Latin words')
    return
  }
  fs.writeFileSync(tokenizerPath, patched)
  log('patched parakeet.js tokenizer to keep spaces before non-Latin words (issue #172)')
}

module.exports = {
  PATCHED_PARAKEET_VERSION,
  TOKENIZER_RELATIVE_PATH,
  patchParakeetTokenizer,
  readInstalledParakeetVersion,
  removeSpaceStripping,
}
