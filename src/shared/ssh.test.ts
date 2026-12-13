import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sshServers } from './ssh'

test('servers list connected hosts first with their latest folder, then the other config hosts', () => {
  const recent = [
    { host: 'apura-vps', folder: '/srv/apura' },
    { host: 'jupyter', folder: '/home/ed/notebooks' },
    { host: 'apura-vps', folder: '/srv/old' },
  ]
  assert.deepEqual(sshServers(recent, ['Apura-VPS', 'backup', 'jupyter', 'gpu-box']), [
    { host: 'apura-vps', folder: '/srv/apura' },
    { host: 'jupyter', folder: '/home/ed/notebooks' },
    { host: 'backup', folder: null },
    { host: 'gpu-box', folder: null },
  ])
})
