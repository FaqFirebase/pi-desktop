import type { PiCommand } from './pi-command'

const SKILL_COMMAND_PREFIX = '/skill:'
// Pi lists its prompt templates as 'prompt'; OMP lists its command files
// (.claude/commands, .agents/commands and the like) as 'file'.
const PROMPT_TEMPLATE_SOURCES: ReadonlySet<string> = new Set(['prompt', 'file'])

// Pi turns `/skill:name args` into this block before the message enters the
// session (`_expandSkillCommand`); Pi's own TUI parses it back the same way.
const SKILL_BLOCK = /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/

function skillCommand(name: string, args: string): string {
  return args ? `${SKILL_COMMAND_PREFIX}${name} ${args}` : `${SKILL_COMMAND_PREFIX}${name}`
}

/**
 * A user message Pi expanded from `/skill:name args`, shown again as the
 * command the user typed; null for any other text.
 */
export function skillCommandText(text: string): string | null {
  const match = SKILL_BLOCK.exec(text)
  return match ? skillCommand(match[1], match[2]?.trim() ?? '') : null
}

/** A typed `/skill:` command in the form `skillCommandText` gives it back; other text unchanged. */
export function normalizeSkillCommand(text: string): string {
  if (!text.startsWith(SKILL_COMMAND_PREFIX)) return text
  const spaceIndex = text.indexOf(' ')
  if (spaceIndex === -1) return text
  return skillCommand(text.slice(SKILL_COMMAND_PREFIX.length, spaceIndex), text.slice(spaceIndex + 1).trim())
}

/**
 * Whether Pi replaces this text with a prompt template's content before the
 * message enters the session (`/name args` for a known template).
 */
export function expandsAsPromptTemplate(text: string, commands: readonly PiCommand[]): boolean {
  const match = /^\/(\S+)/.exec(text)
  return match !== null && commands.some((command) => PROMPT_TEMPLATE_SOURCES.has(command.source) && command.name === match[1])
}
