import { beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import type { Workspace } from '../../shared/ipc-contracts'
import { useAppStore, type ComposerAttachment } from './store'

// Unsent composer drafts themselves are durable per-session storage now (see
// utils/ssh-chat-draft.test.ts and quick-chat/controller.test.ts); what remains
// in the store is staging picked attachments for the active workspace only.

function workspace(id: string): Workspace {
  return { id, name: id, path: `/tmp/${id}`, createdAt: 0, lastActiveAt: 0, color: '#000' }
}

const NOTES_ATTACHMENT: ComposerAttachment = { kind: 'text', name: 'notes.md', path: '/tmp/notes.md', content: '# Notes' }

beforeEach(() => {
  useAppStore.setState({
    workspaces: [workspace('project-a'), workspace('project-b')],
  })
})

test('a picked element stages attachments for the active workspace only', () => {
  useAppStore.setState({ activeWorkspace: workspace('project-a'), pendingInsert: null })
  assert.equal(useAppStore.getState().stagePickedAttachments('project-b', [NOTES_ATTACHMENT]), false)
  assert.equal(useAppStore.getState().pendingInsert, null)
  assert.equal(useAppStore.getState().stagePickedAttachments('project-a', [NOTES_ATTACHMENT]), true)
  assert.deepEqual(useAppStore.getState().pendingInsert?.attachments, [NOTES_ATTACHMENT])
  assert.equal(useAppStore.getState().pendingInsert?.text, '')
  // Staging never sends: nothing reaches the message list.
  assert.deepEqual(useAppStore.getState().messages, [])
})
