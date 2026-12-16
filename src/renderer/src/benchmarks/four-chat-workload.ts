export const WORKLOAD = { version: 1, turns: 12, warmup: 8, samples: 48, panes: 4 } as const

export function history(pane: number) {
  return Array.from({ length: WORKLOAD.turns }, (_, turn) => {
    const id = `pane${pane}-turn${turn}`
    const timestamp = 1730000000000 + turn * 10000
    const tool = `${id}-read`
    return [
      { id, role: 'user', timestamp, content: `Review the cache change in module ${turn} (${id}).` },
      { id: `${id}-call`, role: 'assistant', timestamp: timestamp + 1, content: [{ type: 'toolCall', id: tool, name: 'read', arguments: { path: `src/cache-${turn}.ts` } }] },
      { id: `${id}-result`, role: 'toolResult', timestamp: timestamp + 2, toolCallId: tool, toolName: 'read', content: [{ type: 'text', text: 'export const cache = new Map<string, number>()' }] },
      { id: `${id}-answer`, role: 'assistant', timestamp: timestamp + 3, content: [{ type: 'text', text: `**Review ${turn}**\n\n- Cache hits avoid repeated work.\n- Add a test for empty keys.\n\n\`\`\`ts\nconst hit = cache.get(key) ?? ${turn}\n\`\`\`` }] },
    ]
  }).flat()
}

export function summarize(ms: number[]) {
  if (!ms.length || ms.some(n => n < 0 || !Number.isFinite(n))) throw new Error('Invalid latency samples')
  const sorted = [...ms].sort((a, b) => a - b)
  const rank = (fraction: number) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2))
  return { count: ms.length, unit: 'ms', p50: rank(0.5), p95: rank(0.95), max: rank(1) }
}
