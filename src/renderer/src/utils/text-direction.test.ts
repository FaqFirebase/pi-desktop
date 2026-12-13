import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { detectNodeDirection, type DirectionNode } from './text-direction'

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

  it('ignores inline code when detecting direction', () => {
    const node = el('p', [
      el('code', [text('docs/superpowers/specs/2026-12-13-one-tap-vpn-design.md')]),
      text(' ساخته شد.'),
    ])
    assert.equal(detectNodeDirection(node), 'rtl')
  })

  it('detects Persian list starting with a Latin label as rtl', () => {
    const list = el('ul', [
      el('li', [text('Python: ۱۶ تست سبز ('), el('code', [text('unittest discover')]), text(').')]),
      el('li', [text('Kotlin: ۲۱ تست سبز، شامل ۱۱ تست '), el('code', [text('manifest')]), text(' با fixture پایتون.')]),
      el('li', [text('E2E ساختگی با اپراتور '), el('code', [text('operator.json')]), text(' نام فارسی «تست اپ».')]),
      el('li', [text('نهایی: پاک‌سازی ورودی‌های تست و هیچ اپراتوری در مخزن نمانده.')]),
    ])
    assert.equal(detectNodeDirection(list), 'rtl')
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
