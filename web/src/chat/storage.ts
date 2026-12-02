import type { Participant } from './types'

export type AppSettings = {
  useRealLlm: boolean
  gatewayBaseUrl: string
  gatewayApiKey: string
  adminAlias: string
  adminAware: boolean
  agentsPaused: boolean
}

const SETTINGS_KEY = 'groupchat:settings:v1'
const PARTICIPANTS_KEY = 'groupchat:participants:v1'

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (!raw) return defaultSettings()
    const parsed = JSON.parse(raw) as Partial<AppSettings>
    return {
      ...defaultSettings(),
      ...parsed,
    }
  } catch {
    return defaultSettings()
  }
}

export function saveSettings(settings: AppSettings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
}

export function loadParticipants(): Participant[] | null {
  try {
    const raw = localStorage.getItem(PARTICIPANTS_KEY)
    if (!raw) return null
    return JSON.parse(raw) as Participant[]
  } catch {
    return null
  }
}

export function saveParticipants(participants: Participant[]) {
  localStorage.setItem(PARTICIPANTS_KEY, JSON.stringify(participants))
}

export function defaultSettings(): AppSettings {
  return {
    useRealLlm: false,
    gatewayBaseUrl: 'https://api.openai.com/v1',
    gatewayApiKey: '',
    adminAlias: 'You',
    adminAware: true,
    agentsPaused: false,
  }
}
