import type { IDockviewPanelProps } from 'dockview-react'
import type { ReactNode } from 'react'
import { Coming } from './Placeholder'

export function AgentPanel(_: IDockviewPanelProps): ReactNode {
  return (
    <Coming title="Agent" milestone={5}>
      <p>Chat with any AI agent: Anthropic, OpenAI, Google, or a local model through an OpenAI-compatible endpoint.</p>
      <p>Outside agents (Claude Desktop, ChatGPT, Gemini CLI, Cursor) will connect through the app's local MCP server and use the same tools.</p>
    </Coming>
  )
}
