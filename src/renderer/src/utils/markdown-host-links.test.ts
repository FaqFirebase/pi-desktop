import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import { markdownRehypePlugins, markdownRemarkPlugins } from './markdown-math'

function render(markdown: string): string {
  return renderToStaticMarkup(createElement(
    ReactMarkdown,
    {
      remarkPlugins: markdownRemarkPlugins(false),
      rehypePlugins: markdownRehypePlugins,
    },
    markdown,
  ))
}

function links(html: string): string[] {
  return [...html.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1])
}

test('a scheme-less local address becomes a link', () => {
  assert.deepEqual(links(render('open localhost:3000 now')), ['http://localhost:3000'])
  assert.deepEqual(links(render('try 127.0.0.1:18080/v1 here')), ['http://127.0.0.1:18080/v1'])
  assert.deepEqual(
    links(render('the server is at ai-pc.local:18080/v1 today')),
    ['http://ai-pc.local:18080/v1']
  )
})

test('the address keeps its text and the sentence keeps its punctuation', () => {
  const html = render('See localhost:3000/api. Then stop.')
  assert.deepEqual(links(html), ['http://localhost:3000/api'])
  assert.match(html, />localhost:3000\/api</)
  assert.match(html, /<\/a>\. Then stop\.</)
})

test('an address that already carries a scheme links once', () => {
  assert.deepEqual(links(render('check http://localhost:18080/v1 out')), [
    'http://localhost:18080/v1',
  ])
})

test('code keeps addresses as text', () => {
  assert.deepEqual(links(render('run `localhost:3000` first')), [])
  assert.deepEqual(links(render('```text\nlocalhost:3000/api\n```')), [])
})

test('a key-like word and a plain host are not addresses', () => {
  assert.deepEqual(links(render('port key:8080 is free')), [])
  assert.deepEqual(links(render('see example.com:8443 later')), [])
  assert.deepEqual(links(render('version 1.2.3 is out')), [])
})

test('an address inside a link label is not relinked', () => {
  const html = render('[localhost:3000](http://example.com/target)')
  assert.deepEqual(links(html), ['http://example.com/target'])
})

test('an address inside a reference link label is not relinked', () => {
  const html = render('[localhost:3000][r]\n\n[r]: http://example.com/target')
  assert.deepEqual(links(html), ['http://example.com/target'])
})

test('an address must start a word', () => {
  assert.deepEqual(links(render('see mylocalhost:3000 here')), [])
  assert.deepEqual(links(render('use mongodb://admin:pw@localhost:27017/app now')), [])
  assert.deepEqual(links(render('the host 10.127.0.0.1:80 is remote')), [])
})

test('only a port from 1 to 65535 makes an address', () => {
  assert.deepEqual(links(render('try localhost:65535 now')), ['http://localhost:65535'])
  assert.deepEqual(links(render('try localhost:99999 now')), [])
  assert.deepEqual(links(render('try localhost:0 now')), [])
  assert.deepEqual(links(render('try localhost:300000 now')), [])
})

test('a localhost subdomain is a loopback address', () => {
  assert.deepEqual(links(render('open app.localhost:5173 now')), ['http://app.localhost:5173'])
})
