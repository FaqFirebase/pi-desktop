import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSshTarget, shownSshHosts, uniqueSshHosts } from './ssh'

test('the chosen servers are shown; until there are any, the ones connected before', () => {
  const recent = [
    { host: 'apura-vps', folder: '/srv/apura' },
    { host: 'jupyter-ssh' },
    { host: 'APURA-VPS', folder: '/srv/old' },
  ]
  assert.deepEqual(shownSshHosts([], recent), ['apura-vps', 'jupyter-ssh'])
  assert.deepEqual(shownSshHosts(['jupyter-ssh', 'apura-server'], recent), ['jupyter-ssh', 'apura-server'])
})

test('host lists drop invalid entries and repeats in another case', () => {
  assert.deepEqual(uniqueSshHosts(['jupyter-ssh', 'Jupyter-SSH', 'a b', 7, '-oProxyCommand=x', 'dev@box']), ['jupyter-ssh', 'dev@box'])
})

test('a target may leave the folder out, but a folder given must be absolute', () => {
  assert.equal(isSshTarget({ host: 'jupyter-ssh' }), true)
  assert.equal(isSshTarget({ host: 'jupyter-ssh', folder: '/home/dev' }), true)
  for (const folder of ['relative', '', '/tmp\0x', null]) assert.equal(isSshTarget({ host: 'jupyter-ssh', folder }), false)
})
