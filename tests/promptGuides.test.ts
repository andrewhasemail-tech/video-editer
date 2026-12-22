import { describe, expect, it } from 'vitest'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PROMPT_GUIDES,
  PROMPT_GUIDE_IDS,
  cleanPrompt,
  promptGuideId,
  promptMismatch,
  promptRequest,
  quickDraft,
  sceneExcerpt,
  writtenFor,
  type PromptBrief
} from '../src/shared/promptGuides'
import { newShot, parseShotFile, serializeShotFile } from '../src/shared/shots'
import { SEEDANCE_TIERS, VIDEO_MODELS } from '../src/shared/video'
import { VideoService, type VideoDeps } from '../src/main/video/generate'

const camera = { start: { pos: [0, -5, 1.6] as [number, number, number], target: [0, 0, 1.6] as [number, number, number], lens: 35 } }
const shot = { ...newShot('s1'), description: 'Mia walks to the window', type: 'Wide', lens: 24, move: 'Push in' }
const refs = ['Characters/Mia/a.jpg', 'Locations/Gym/b.jpg']
const notes = { 'Characters/Mia': 'A tall woman in a red hoodie', 'Locations/Gym': 'An old brick gym' }
const brief = (b: Partial<PromptBrief>): PromptBrief => ({ model: 'wan', shot, seconds: 5, audio: false, refs, notes, ...b })

describe('prompt guides', () => {
  it('has complete, dated guides with their sources', () => {
    for (const id of PROMPT_GUIDE_IDS) {
      const g = PROMPT_GUIDES[id]
      for (const d of [g.reviewed, g.updated]) expect(new Date(d).toISOString().slice(0, 10)).toBe(d)
      expect(g.reviewed >= g.updated).toBe(true)
      expect(g.whatChanged).toBeTruthy()
      for (const list of [g.tips, g.rules, g.withGuide, g.withoutGuide, g.sources]) expect(list.length).toBeGreaterThan(0)
      for (const s of g.sources) expect(s).toMatch(/^https:\/\//)
    }
  })

  it('picks the guide by model and Seedance version', () => {
    expect(promptGuideId('seedance')).toBe('seedance-2.0')
    expect(promptGuideId('seedance', 'fast')).toBe('seedance-2.0')
    expect(promptGuideId('seedance', 'v2.5')).toBe('seedance-2.5')
    expect(promptGuideId('wan')).toBe('wan-3.0')
    expect(promptGuideId('ltx')).toBe('ltx-2.5')
  })

  it('asks for a different prompt per model, and says what is sent with it', () => {
    const wan = promptRequest(brief({ shot: { ...shot, camera } }))
    expect(wan.system).toContain('Wan 3.0')
    expect(wan.system).toContain(PROMPT_GUIDES['wan-3.0'].withGuide[0])
    expect(wan.text).toContain('Image 1 shows the character Mia.')
    expect(wan.text).toContain('A guide video of the camera move')
    expect(wan.text).toContain('Sound: off')

    const ltx = promptRequest(brief({ model: 'ltx', refs: [], first: refs[0], audio: true, shot: { ...shot, camera, guideOff: true } }))
    expect(ltx.system).toContain(PROMPT_GUIDES['ltx-2.5'].withoutGuide[0])
    expect(ltx.system).not.toContain(PROMPT_GUIDES['ltx-2.5'].withGuide[0])
    expect(ltx.text).toContain('No guide video is sent.')
    expect(ltx.text).toContain('opens on a picture of the character Mia')
    expect(ltx.text).not.toContain('Image 1')
    expect(ltx.text).toContain('A tall woman in a red hoodie')

    expect(promptRequest(brief({ shot: { ...shot, prompt: 'Mia runs.' } })).text).toMatch(/Keep everything it asks for.*\nMia runs\.$/)
  })

  it('drafts in each model’s own shape without an agent', () => {
    const draft = (b: Partial<PromptBrief>): string => quickDraft(brief(b))
    expect(draft({ model: 'seedance' })).toMatch(/^Mia walks to the window\. With Mia\. Set in Gym\./)
    expect(draft({ model: 'seedance', tier: 'v2.5' })).toContain('\nAction: Mia walks to the window.\n')
    expect(draft({ shot: { ...shot, camera } })).toContain('Every grey surface becomes a real material')
    expect(draft({ shot: { ...shot, move: 'Static' } })).toContain('Fixed shot, camera static.')
    const ltx = draft({ model: 'ltx' })
    expect(ltx).toContain('A tall woman in a red hoodie.')
    expect(ltx).not.toMatch(/With Mia|\n|No text/)
  })

  it('says when a prompt was written for another model or an older guide, but leaves typed prompts alone', () => {
    const promptFor = writtenFor('seedance-2.0')
    expect(promptMismatch({ prompt: 'x', promptFor }, 'seedance-2.0')).toBeNull()
    expect(promptMismatch({ prompt: 'x', promptFor }, 'wan-3.0')).toContain('written for Seedance 2.0')
    expect(promptMismatch({ prompt: 'x', promptFor: { ...promptFor, updated: '2020-01-01' } }, 'seedance-2.0')).toContain('has changed')
    expect(promptMismatch({ prompt: 'x' }, 'wan-3.0')).toBeNull()
    const kept = parseShotFile(serializeShotFile([{ ...shot, prompt: 'x', promptFor }])).shots[0]
    expect(kept.promptFor).toEqual(promptFor)
    const bad = JSON.stringify({ shots: [{ ...shot, prompt: 'x', promptFor: { guide: '../nope', updated: '2026-01-01' } }] })
    expect(parseShotFile(bad).shots[0].promptFor).toBeUndefined()
  })

  it('still offers a rewrite when the model a prompt was written for has left the app', () => {
    const old = parseShotFile(JSON.stringify({ shots: [{ ...shot, prompt: 'x', promptFor: { guide: 'wan-2.2', updated: '2025-08-01' } }] })).shots[0]
    expect(old.promptFor?.guide).toBe('wan-2.2')
    expect(promptMismatch(old, 'wan-3.0')).toContain('a model no longer in the app')
  })

  it('covers every generator in the app, each guide by at least one', () => {
    const used = new Set(VIDEO_MODELS.flatMap((m) => SEEDANCE_TIERS.map((t) => promptGuideId(m, t))))
    expect([...used].sort()).toEqual([...PROMPT_GUIDE_IDS].sort())
    for (const model of VIDEO_MODELS) expect(quickDraft(brief({ model })).length).toBeGreaterThan(50)
  })

  it('unwraps the answer and trims a long scene round the shot’s line', () => {
    expect(cleanPrompt('```\nA wide shot.\n```')).toBe('A wide shot.')
    expect(cleanPrompt('**Prompt:**\n\nA wide shot.')).toBe('A wide shot.')
    expect(cleanPrompt('"A wide shot."')).toBe('A wide shot.')
    expect(cleanPrompt('"Go," she says. "Now."')).toBe('"Go," she says. "Now."')
    const long = `${'a '.repeat(5000)}She stops.${' b'.repeat(5000)}`
    const cut = sceneExcerpt(long, 'She stops.')
    expect(cut).toContain('She stops.')
    expect(cut.length).toBeLessThan(6010)
  })
})

describe('writing a prompt with the agent', () => {
  const setup = async (over: Partial<VideoDeps>, s = {}): Promise<{ svc: VideoService; root: string }> => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-prompt-'))
    const mia = path.join(root, 'Photos', 'Characters', 'Mia')
    await fs.mkdir(mia, { recursive: true })
    await fs.writeFile(path.join(mia, 'a.jpg'), 'photo')
    await fs.writeFile(path.join(mia, 'notes.md'), 'Red hoodie.')
    const svc = new VideoService({
      fetch: async () => new Response(''),
      encrypt: (t) => t,
      decrypt: (b) => b,
      readSettings: async () => ({}),
      writeSettings: async () => undefined,
      shot: async () => ({
        shot: { ...shot, videoModel: 'wan', refPhotos: ['Characters/Mia/a.jpg', 'Characters/Mia/gone.jpg'], ...s },
        label: '1A',
        referencesDir: root
      }),
      guideVideo: async () => '',
      shrinkImage: (d) => d,
      scene: async () => ({ title: 'Gym', text: 'Mia waits.' }),
      addTake: async () => undefined,
      tempFile: () => '',
      progress: () => undefined,
      ...over
    })
    return { svc, root }
  }

  it('sends the shot, scene, notes and readable photos, and returns the prompt with its guide', async () => {
    const asked: { text: string; images: unknown[] }[] = []
    const ask = async (_s: string, text: string, images: unknown[]): Promise<string> => (asked.push({ text, images }), '```\nA woman walks.\n```')
    const { svc, root } = await setup({ ask })
    expect(await svc.writePrompt(root, 'sc', 's1')).toEqual({ prompt: 'A woman walks.', promptFor: writtenFor('wan-3.0') })
    expect(asked[0].images).toHaveLength(1)
    expect(asked[0].text).toContain('in order: Image 1, Mia.')
    expect(asked[0].text).toContain('Red hoodie.')
    expect(asked[0].text).toContain('Mia waits.')
    const blind = await setup({ ask, seesPictures: () => false })
    await blind.svc.writePrompt(blind.root, 'sc', 's1')
    expect(asked[1].images).toHaveLength(0)
    expect(asked[1].text).not.toContain('attached pictures')
    for (const r of [root, blind.root]) await fs.rm(r, { recursive: true, force: true })
  })

  it('can be cancelled, and asks for a description first', async () => {
    const { svc, root } = await setup({
      ask: (_s, _t, _i, signal) =>
        new Promise((_ok, no) => (signal.addEventListener('abort', () => no(new Error('stopped'))), setTimeout(() => svc.cancelPrompt('s1'))))
    })
    await expect(svc.writePrompt(root, 'sc', 's1')).rejects.toThrow('Cancelled')
    const empty = await setup({ ask: async () => 'x' }, { description: '' })
    await expect(empty.svc.writePrompt(empty.root, 'sc', 's1')).rejects.toThrow('Say what happens')
    for (const r of [root, empty.root]) await fs.rm(r, { recursive: true, force: true })
  })
})
