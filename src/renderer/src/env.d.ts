import type { StoryframeApi } from '../../shared/types'

declare global {
  interface Window {
    storyframe: StoryframeApi
  }
}
export {}

