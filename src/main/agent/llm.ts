import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { PROVIDERS, type ChatPart, type ProviderId } from '../../shared/agent'
import { TOOL_DEFS, summarize, type ToolResult } from './tools'

export const SYSTEM_PROMPT = `You are the assistant inside Video Generating App, an app for writers and directors. A project has scenes; each scene has its text, a shot list (shots labelled by scene number and letter, like 4A, 4B), a Blender set with a 3D blockout, and reference pictures.

You help turn scenes into shots: read the scene, propose shots tied to the lines they cover, place cameras, build rough sets from reference pictures, and check framing with preview renders. Use the tools rather than guessing what the project holds. The project's Photos hold a location bible and a folder per character (list_photos, view_photo): check them when a scene names a place or a character, so sets and shots stay consistent.

Your changes to the shot list, cameras, sets and scene text apply at once and show in the chat; say briefly what you changed. Blender coordinates are metres with Z up and the ground at z = 0; a person is about 1.7 m tall.

To build a set from a photo: view_reference first, work out the camera the photo was taken from, then build_environment with that camera and the reference so you see your set next to the photo; fix and build again until the big shapes line up (two or three rounds is usually enough). Never enclose the scene in a sky dome or giant sphere. Build trees and bushes with shape "tree", steps with "stairs" and handrails with "railing", never spheres. For real props (benches, chairs, vehicles, lamps), search_models finds free Poly Haven models to place with shape "model". Keep the camera level (target at camera height) unless the photo's horizon is far from the middle.

When run_blender_python is available (the user turned on Blender scripts), prefer it for sets from photos, the way a 3D artist works: look at the photo, block out the ground and big masses with add_box first and render against the photo, then refine in several calls (curved walls and terraces with bmesh or curves, stairs with real steps, windows, bevels, materials with the photo's colours, Poly Haven props with import_model, the sun from the photo's shadows). Render and compare after each part, and keep going until it matches; ten or more rounds is normal.

Keep replies short and concrete.`

export interface LlmConfig {
  provider: ProviderId
  model: string
  apiKey: string
  baseURL?: string
}

export type RunTool = (name: string, input: Record<string, unknown>) => Promise<ToolResult>

export interface TurnEvents {
  /** Adds a part to the assistant's message as the turn goes. */
  part(p: ChatPart): void
}

const MAX_STEPS = 40

/** Models that take the server-side refusal fallback ("default" form). */
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5'])

/**
 * A conversation with one provider and model. History is kept in that provider's own format,
 * so switching provider or model starts a new conversation.
 */
export abstract class Conversation {
  constructor(readonly cfg: LlmConfig) {}
  abstract send(text: string, images: { mime: string; data: string }[], runTool: RunTool, ev: TurnEvents, signal: AbortSignal): Promise<void>

  static create(cfg: LlmConfig): Conversation {
    return cfg.provider === 'anthropic' ? new AnthropicConversation(cfg) : new OpenAIConversation(cfg)
  }
}

class AnthropicConversation extends Conversation {
  private client: Anthropic
  private messages: Anthropic.Beta.BetaMessageParam[] = []

  constructor(cfg: LlmConfig) {
    super(cfg)
    this.client = new Anthropic({ apiKey: cfg.apiKey })
  }

  async send(text: string, images: { mime: string; data: string }[], runTool: RunTool, ev: TurnEvents, signal: AbortSignal): Promise<void> {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [
      ...images.map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.mime as 'image/png', data: im.data } })),
      { type: 'text', text }
    ]
    this.messages.push({ role: 'user', content })
    const tools = TOOL_DEFS.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as unknown as Anthropic.Beta.BetaTool.InputSchema }))
    const fallback = FALLBACK_MODELS.has(this.cfg.model)

    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await this.client.beta.messages.create(
        {
          model: this.cfg.model,
          max_tokens: 16000,
          system: SYSTEM_PROMPT,
          tools,
          messages: this.messages,
          ...(fallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {})
        },
        { signal }
      )
      // Keep the whole content, thinking blocks included, for the next request.
      this.messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] })
      for (const b of res.content) if (b.type === 'text' && b.text.trim()) ev.part({ type: 'text', text: b.text })

      if (res.stop_reason === 'refusal') {
        ev.part({ type: 'text', text: 'The model declined this request.' })
        return
      }
      if (res.stop_reason === 'max_tokens') {
        ev.part({ type: 'text', text: '(The reply was cut off at its length limit.)' })
        return
      }
      if (res.stop_reason === 'pause_turn') continue
      const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
      if (res.stop_reason !== 'tool_use' || !calls.length) return

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
      for (const call of calls) {
        const input = (call.input ?? {}) as Record<string, unknown>
        const r = await runTool(call.name, input)
        ev.part({ type: 'tool', name: call.name, summary: r.isError ? r.text : summarize(call.name, input), ok: !r.isError })
        for (const im of r.images ?? []) ev.part({ type: 'image', url: `data:${im.mime};base64,${im.data}` })
        results.push({
          type: 'tool_result',
          tool_use_id: call.id,
          is_error: r.isError || undefined,
          content: [
            { type: 'text', text: r.text },
            ...(r.images ?? []).map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.mime as 'image/png', data: im.data } }))
          ]
        })
      }
      // All results for one turn go back in a single message.
      this.messages.push({ role: 'user', content: results })
    }
    ev.part({ type: 'text', text: '(Stopped after many tool steps. Ask me to carry on if needed.)' })
  }
}

const imageParts = (images: { mime: string; data: string }[]): OpenAI.Chat.ChatCompletionContentPartImage[] =>
  images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } }))

/** OpenAI, Google Gemini (through its OpenAI-compatible endpoint) and local servers. */
class OpenAIConversation extends Conversation {
  private client: OpenAI
  private messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: 'system', content: SYSTEM_PROMPT }]

  constructor(cfg: LlmConfig) {
    super(cfg)
    const base = cfg.baseURL || PROVIDERS[cfg.provider].baseURL || undefined
    this.client = new OpenAI({ apiKey: cfg.apiKey || 'not-needed', baseURL: base })
  }

  async send(text: string, images: { mime: string; data: string }[], runTool: RunTool, ev: TurnEvents, signal: AbortSignal): Promise<void> {
    this.messages.push({ role: 'user', content: images.length ? [...imageParts(images), { type: 'text', text }] : text })
    const tools: OpenAI.Chat.ChatCompletionTool[] = TOOL_DEFS.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.input_schema as unknown as Record<string, unknown> }
    }))

    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await this.client.chat.completions.create({ model: this.cfg.model, messages: this.messages, tools }, { signal })
      const choice = res.choices[0]
      if (!choice) throw new Error('The model returned no answer')
      const msg = choice.message
      this.messages.push(msg as OpenAI.Chat.ChatCompletionMessageParam)
      if (msg.content?.trim()) ev.part({ type: 'text', text: msg.content })
      if (msg.refusal) ev.part({ type: 'text', text: msg.refusal })
      const calls = (msg.tool_calls ?? []).filter((c) => c.type === 'function')
      if (!calls.length) {
        if (choice.finish_reason === 'length') ev.part({ type: 'text', text: '(The reply was cut off at its length limit.)' })
        return
      }
      const pictures: { mime: string; data: string }[] = []
      for (const call of calls) {
        let input: Record<string, unknown> = {}
        try {
          input = JSON.parse(call.function.arguments || '{}')
        } catch {
          /* bad JSON: the tool reports missing fields */
        }
        const r = await runTool(call.function.name, input)
        ev.part({ type: 'tool', name: call.function.name, summary: r.isError ? r.text : summarize(call.function.name, input), ok: !r.isError })
        for (const im of r.images ?? []) ev.part({ type: 'image', url: `data:${im.mime};base64,${im.data}` })
        pictures.push(...(r.images ?? []))
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: (r.isError ? 'Error: ' : '') + r.text + (r.images?.length ? ' (picture attached in the next message)' : '') })
      }
      // Tool messages carry text only, so pictures follow as a user message.
      if (pictures.length) this.messages.push({ role: 'user', content: [{ type: 'text', text: 'Pictures from the tool results:' }, ...imageParts(pictures)] })
    }
    ev.part({ type: 'text', text: '(Stopped after many tool steps. Ask me to carry on if needed.)' })
  }
}

/** One question and its answer in text, without tools. */
export async function completeText(cfg: LlmConfig, system: string, text: string, images: { mime: string; data: string }[], signal: AbortSignal): Promise<string> {
  if (cfg.provider === 'anthropic') {
    const res = await new Anthropic({ apiKey: cfg.apiKey }).beta.messages.create(
      {
        model: cfg.model,
        max_tokens: 16000,
        system,
        messages: [
          {
            role: 'user',
            content: [
              ...images.map((im) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: im.mime as 'image/png', data: im.data } })),
              { type: 'text' as const, text }
            ]
          }
        ],
        ...(FALLBACK_MODELS.has(cfg.model) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {})
      },
      { signal }
    )
    if (res.stop_reason === 'refusal') throw new Error('The model declined this request')
    if (res.stop_reason === 'max_tokens') throw new Error('The answer was cut off at its length limit')
    return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('')
  }
  const client = new OpenAI({ apiKey: cfg.apiKey || 'not-needed', baseURL: cfg.baseURL || PROVIDERS[cfg.provider].baseURL || undefined })
  const res = await client.chat.completions.create(
    {
      model: cfg.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: images.length ? [...imageParts(images), { type: 'text', text }] : text }
      ]
    },
    { signal }
  )
  const choice = res.choices[0]
  if (choice?.message.refusal) throw new Error(`The model declined this request: ${choice.message.refusal}`)
  if (choice?.finish_reason === 'length') throw new Error('The answer was cut off at its length limit')
  return choice?.message.content ?? ''
}

/** Models the provider offers, newest first where the API says. */
export async function listModels(cfg: Omit<LlmConfig, 'model'>): Promise<string[]> {
  if (cfg.provider === 'anthropic') {
    const client = new Anthropic({ apiKey: cfg.apiKey })
    const out: string[] = []
    for await (const m of client.models.list({ limit: 100 })) out.push(m.id)
    return out
  }
  const client = new OpenAI({ apiKey: cfg.apiKey || 'not-needed', baseURL: cfg.baseURL || PROVIDERS[cfg.provider].baseURL || undefined })
  const out: string[] = []
  for await (const m of client.models.list()) out.push(m.id.replace(/^models\//, ''))
  return out.sort()
}
