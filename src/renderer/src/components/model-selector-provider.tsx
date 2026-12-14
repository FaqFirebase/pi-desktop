import { Github, Gitlab } from 'lucide-react'

// Small monochrome marks stay legible in user themes and never contact a provider.
function providerGlyph(provider: string): React.ReactNode {
  switch (provider.toLowerCase()) {
    case 'github':
    case 'github-copilot':
      return <Github size={16} />
    case 'gitlab':
      return <Gitlab size={16} />
    case 'openai':
    case 'openai-codex':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
          {[0, 60, 120, 180, 240, 300].map((angle) => (
            <path key={angle} transform={`rotate(${angle} 12 12)`} d="M8 14.3V9.7l6.5-3.75a4.8 4.8 0 0 1 6.4 6.75" />
          ))}
        </svg>
      )
    case 'anthropic':
    case 'anthropic-claude':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path fillRule="evenodd" d="M.5 20 7 4h4l6.5 16h-4l-1.3-3.5H5.8L4.5 20Zm6.5-7h4L9 7.8ZM13 4h4l6.5 16h-4Z" />
        </svg>
      )
    case 'google':
    case 'google-vertex':
    case 'google-gemini-cli':
    case 'gemini':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M12 0C13 7.5 16.5 11 24 12c-7.5 1-11 4.5-12 12C11 16.5 7.5 13 0 12 7.5 11 11 7.5 12 0Z" />
        </svg>
      )
    case 'azure':
    case 'azure-openai':
    case 'azure-openai-responses':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M1 1h10v10H1Zm12 0h10v10H13ZM1 13h10v10H1Zm12 0h10v10H13Z" />
        </svg>
      )
    case 'deepseek':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path fillRule="evenodd" d="M1 9q5-5 11 0l5 4q2-1 2-3-4-2-3-6l4 2 4-2q0 4-3 6-1 10-10 10Q3 20 1 9Zm4 2a1 1 0 1 0 2 0 1 1 0 0 0-2 0Z" />
        </svg>
      )
    case 'openrouter':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round">
          <path d="M1 12h3c6 0 7-7 13-7h5m-5-4 5 4-5 4M1 12h3c6 0 7 7 13 7h5m-5-4 5 4-5 4" />
        </svg>
      )
    case 'opencode':
    case 'opencode-go':
    case 'opencode-zen':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path fillRule="evenodd" d="M3 2h18v20H3Zm4 4v12h10V6Z" />
          <path opacity=".5" d="M7 12h10v6H7Z" />
        </svg>
      )
    case 'mistral':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M2 3h4v4h4v4h4V7h4V3h4v18h-4V11h-4v5h-4v-5H6v10H2Z" />
        </svg>
      )
    case 'xai':
      return (
        <svg viewBox="0 0 24 24" fill="currentColor">
          <path d="M2 5h5l4.5 6L20 0h3L13 13l7 9h-5l-4.5-6L5 23H2l7-9ZM20 8l3-4v16l-3-4Z" />
        </svg>
      )
    case 'ollama':
    case 'ollama-cloud':
      return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M5 10C2 0 7-1 9 7q3-1 6 0c2-8 7-7 4 3 5 6 1 12-7 12S0 16 5 10Z" />
          <path d="M8 13h.2m7.6 0h.2M8 21c0-7 8-7 8 0m-5-3h2" />
        </svg>
      )
    default: {
      const parts = provider.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
      const letters = parts.length > 1 ? Array.from(parts[0])[0] + Array.from(parts[1])[0] : parts[0] ?? provider
      return Array.from(letters.toUpperCase()).slice(0, 2).join('')
    }
  }
}

export function ProviderMark({ provider }: { provider: string }): React.JSX.Element {
  return (
    <span
      aria-hidden="true"
      className="flex size-4 shrink-0 items-center justify-center text-[10px] font-bold text-primary [&>svg]:size-full"
    >
      {providerGlyph(provider)}
    </span>
  )
}
