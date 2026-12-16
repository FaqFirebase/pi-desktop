import { arch, platform, cpus } from 'node:os'
import { runChromiumProbe } from '../src/renderer/src/components/chromium-probe.test-helper'

async function main() {
  const run = await runChromiumProbe(new URL('../src/renderer/src/benchmarks/four-chat.fixture.tsx', import.meta.url), 'FourChatBench', { benchmark: true })
  if (run.status !== 0 || run.results.length !== 1) throw new Error([run.error, run.stderr, ...run.results.map(r => r.error)].filter(Boolean).join('\n') || 'No benchmark result')
  console.log(JSON.stringify({ platform: platform(), arch: arch(), cpu: cpus()[0]?.model, ...run.results[0] }, null, 2))
}

main().catch(error => { console.error(error); process.exitCode = 1 })
