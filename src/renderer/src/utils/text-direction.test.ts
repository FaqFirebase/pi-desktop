import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { detectNodeDirection, detectTextDirection, isolateText, latestPromptDirection, type DirectionNode } from './text-direction'

const text = (value: string): DirectionNode => ({ type: 'text', value })
const el = (tagName: string, children: DirectionNode[]): DirectionNode => ({ type: 'element', tagName, children })

describe('detectNodeDirection', () => {
  it('detects pure Persian paragraph as rtl', () => {
    assert.equal(detectNodeDirection(el('p', [text('کامیـتی انجام ندادم.')])), 'rtl')
  })

  it('detects pure English paragraph as ltr', () => {
    assert.equal(detectNodeDirection(el('p', [text('No commit was made.')])), 'ltr')
  })

  it('returns auto when no strong characters exist', () => {
    assert.equal(detectNodeDirection(el('p', [text('12345 — '), el('code', [text('foo.ts')])])), 'auto')
    assert.equal(detectNodeDirection(undefined), 'auto')
  })

  it('ignores inline code, pre blocks, and raw URLs when detecting direction', () => {
    const withCode = el('p', [
      el('code', [text('docs/superpowers/specs/2026-12-13-one-tap-vpn-design.md')]),
      text(' ساخته شد.'),
    ])
    assert.equal(detectNodeDirection(withCode), 'rtl')

    const withUrl = el('p', [
      text('لینک: https://github.com/FaqFirebase/pi-desktop/actions/workflows/build.yml'),
    ])
    assert.equal(detectNodeDirection(withUrl), 'rtl')

    const withPre = el('blockquote', [
      el('pre', [el('code', [text('const veryLongEnglishIdentifier = true;')])]),
      text('نکته مهم'),
    ])
    assert.equal(detectNodeDirection(withPre), 'rtl')
  })

  it('detects Persian list starting with Latin labels as rtl', () => {
    const list = el('ul', [
      el('li', [text('Python: ۱۶ تست سبز ('), el('code', [text('unittest discover')]), text(').')]),
      el('li', [text('Kotlin: ۲۱ تست سبز، شامل ۱۱ تست '), el('code', [text('manifest')]), text(' با fixture پایتون.')]),
      el('li', [text('E2E ساختگی با اپراتور '), el('code', [text('operator.json')]), text(' نام فارسی «تست اپ».')]),
      el('li', [text('نهایی: پاک‌سازی ورودی‌های تست و هیچ اپراتوری در مخزن نمانده.')]),
    ])
    assert.equal(detectNodeDirection(list), 'rtl')
  })

  it('detects nested Persian and English lists independently', () => {
    const persianSubList = el('ul', [
      el('li', [el('code', [text('keygen.py')]), text(' روی Windows '), el('code', [text('\\r\\n')]), text(' می‌نوشت.')]),
      el('li', [el('code', [text('Properties.load')]), text(' نام اپ فارسی را می‌خواند.')]),
    ])
    assert.equal(detectNodeDirection(persianSubList), 'rtl')

    const englishSubList = el('ul', [
      el('li', [text('Keep all code blocks strictly left-to-right.')]),
      el('li', [text('Do not alter English list alignment.')]),
    ])
    assert.equal(detectNodeDirection(englishSubList), 'ltr')
  })

  it('detects Persian and English tables correctly', () => {
    const persianTable = el('table', [
      el('thead', [el('tr', [el('th', [text('وضعیت')]), el('th', [text('توضیح')])])]),
      el('tbody', [el('tr', [el('td', [text('سبز')]), el('td', [text('تست واحد پاس شد')])])]),
    ])
    assert.equal(detectNodeDirection(persianTable), 'rtl')

    const englishTable = el('table', [
      el('thead', [el('tr', [el('th', [text('Badge')]), el('th', [text('Meaning')])])]),
      el('tbody', [el('tr', [el('td', [text('MOD')]), el('td', [text('Modified file')])])]),
    ])
    assert.equal(detectNodeDirection(englishTable), 'ltr')
  })

  it('keeps English list mentioning a Persian word as ltr', () => {
    const list = el('ul', [
      el('li', [text('Fix rendering for Persian word "سلام" in chat.')]),
      el('li', [text('Keep all code blocks strictly left-to-right.')]),
    ])
    assert.equal(detectNodeDirection(list), 'ltr')
  })

  it('keeps Persian label with tie-length Latin prefix as rtl', () => {
    const item = el('p', [text('Python: ۱۶ تست سبز ('), el('code', [text('unittest discover')]), text(').')])
    assert.equal(detectNodeDirection(item), 'rtl')
  })
})

describe('detectTextDirection', () => {
  it('counts non-Latin LTR letters against RTL letters', () => {
    assert.equal(detectTextDirection('Привет, это слово "سلام" по-персидски'), 'ltr')
    assert.equal(detectTextDirection('Καλημέρα κόσμε שלום'), 'ltr')
    assert.equal(detectTextDirection('こんにちは世界 مرحبا'), 'ltr')
    assert.equal(detectTextDirection('Café, élève, garçon — مرحبا'), 'ltr')
    assert.equal(detectTextDirection('שלום עולם, привет'), 'rtl')
  })

  it('handles plain Persian and English user messages', () => {
    assert.equal(detectTextDirection('سلام، این کد رو بررسی کن'), 'rtl')
    assert.equal(detectTextDirection('Please check this code'), 'ltr')
    assert.equal(detectTextDirection(''), 'auto')
    assert.equal(detectTextDirection('12345'), 'auto')
  })

  it('ignores fenced code blocks, inline code, and URLs in user messages', () => {
    const msg = 'Python: این خط کار نمی‌کند\n```ts\nconst longEnglishVariableName = fetchDataFromServer();\n```'
    assert.equal(detectTextDirection(msg), 'rtl')

    const withUrl = 'این صفحه رو ببین https://github.com/FaqFirebase/pi-desktop/issues/123'
    assert.equal(detectTextDirection(withUrl), 'rtl')

    const englishWithPersian = 'Fix the bug where "سلام" is misaligned in markdown lists.'
    assert.equal(detectTextDirection(englishWithPersian), 'ltr')
  })
})

describe('fallback direction', () => {
  it('gives a block with few letters the fallback direction', () => {
    assert.equal(detectNodeDirection(el('p', [text('Done.')]), 'rtl'), 'rtl')
    assert.equal(detectTextDirection('Python', 'rtl'), 'rtl')
    assert.equal(detectTextDirection('سلام', 'ltr'), 'ltr')
  })

  it('lets a block with enough letters decide its own direction', () => {
    assert.equal(detectNodeDirection(el('p', [text('No commit was made today.')]), 'rtl'), 'ltr')
    assert.equal(detectTextDirection('کامیـتی انجام ندادم امروز', 'ltr'), 'rtl')
  })

  it('ignores an auto fallback', () => {
    assert.equal(detectNodeDirection(el('p', [text('Done.')]), 'auto'), 'ltr')
    assert.equal(detectTextDirection('سلام', 'auto'), 'rtl')
  })

  it('keeps a streamed Persian reply on one side from its first word', () => {
    const reply = 'Python نسخه جدید را نصب کن و بعد تست‌ها را دوباره اجرا کن.'
    const words = reply.split(' ')
    const hint = latestPromptDirection([{ role: 'user', content: 'چطور تست‌ها را اجرا کنم؟' }])
    for (let count = 1; count <= words.length; count++) {
      const streamed = words.slice(0, count).join(' ')
      const fallback = detectTextDirection(streamed, hint)
      assert.equal(detectNodeDirection(el('p', [text(streamed)]), fallback), 'rtl', streamed)
    }
  })
})

describe('latestPromptDirection', () => {
  it('reads the direction of the latest user message', () => {
    const messages = [
      { role: 'user', content: 'Please check this code' },
      { role: 'assistant', content: 'Sure, here it is.' },
      { role: 'user', content: 'سلام، این کد رو بررسی کن' },
      { role: 'assistant', content: 'Python' },
    ]
    assert.equal(latestPromptDirection(messages), 'rtl')
    assert.equal(latestPromptDirection(messages.slice(0, 2)), 'ltr')
  })

  it('returns auto without a user message', () => {
    assert.equal(latestPromptDirection([]), 'auto')
    assert.equal(latestPromptDirection([{ role: 'assistant', content: 'Hello there' }]), 'auto')
  })
})

describe('isolateText', () => {
  it('wraps the text in first-strong and pop isolate marks', () => {
    assert.equal(isolateText('سلام'), '\u2068سلام\u2069')
    assert.equal(isolateText(''), '\u2068\u2069')
  })
})
