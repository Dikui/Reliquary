import { computed, ref } from 'vue'
import { snapshotDate, type ShelfModel } from './shelf'

const endpoint = '/api/v1/showcase/chat'
const statusRetryDelays = [0, 3_000, 6_000]
const statusTimeoutMs = 8_000
const unavailable = '展示助手暂时不可用，请稍后重试。'
const timedOut = '回答超时，请缩小问题范围后再试。'

interface ChatTurn {
  question: string
  answer: string
  asOf: string | null
  modelIds: string[]
}

type Attempt =
  | { question: string; status: 'pending' }
  | { question: string; status: 'failed'; message: string }

type ModelLink = Pick<ShelfModel, 'id' | 'name'>

export function presentChatAnswer(
  { answer, asOf, modelIds }: Pick<ChatTurn, 'answer' | 'asOf' | 'modelIds'>,
  models: readonly ModelLink[],
) {
  const byId = new Map(models.map(model => [model.id, model]))
  const relatedModels = [...new Set(modelIds)].flatMap(id => byId.get(id) ?? [])
  const byName = new Map<string, string | null>()
  for (const { id, name } of relatedModels) {
    const key = name.toLowerCase()
    if (key) byName.set(key, byName.has(key) ? null : id)
  }
  const names = [...byName.keys()].sort((a, b) => b.length - a.length)
    .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const parts: { text: string; modelId?: string }[] = []
  const linkedIds = new Set<string>()
  let offset = 0
  if (names.length) {
    const pattern = new RegExp('(?<![a-z0-9-])(?:' + names.join('|') + ')(?![a-z0-9-])', 'gi')
    for (const match of answer.matchAll(pattern)) {
      const modelId = byName.get(match[0].toLowerCase())
      if (!modelId) continue
      if (match.index > offset) parts.push({ text: answer.slice(offset, match.index) })
      parts.push({ text: match[0], modelId })
      linkedIds.add(modelId)
      offset = match.index + match[0].length
    }
  }
  if (offset < answer.length) parts.push({ text: answer.slice(offset) })
  return { parts, date: snapshotDate(asOf ?? ''), relatedModels: relatedModels.filter(model => !linkedIds.has(model.id)) }
}

function requestBody(turns: ChatTurn[], question: string) {
  // Keep recent complete turns within the proxy's 16 KiB JSON body limit.
  const history = turns.slice(-10).flatMap(turn => {
    const chars = [...turn.answer]
    return [
      { role: 'user', text: turn.question },
      { role: 'assistant', text: chars.length > 1000 ? chars.slice(0, 1000).join('') + '…' : turn.answer },
    ]
  })
  let body = JSON.stringify({ history, question })
  const encoder = new TextEncoder()
  while (encoder.encode(body).length > 16 * 1024 && history.length) {
    history.splice(0, 2)
    body = JSON.stringify({ history, question })
  }
  return body
}

// Leave time for the server's 60-second deadline and the proxy's 65-second fallback.
export function useShowcaseChat(request: typeof fetch = fetch, timeoutMs = 70_000) {
  const ready = ref(false)
  const question = ref('')
  const turns = ref<ChatTurn[]>([])
  const attempt = ref<Attempt | null>(null)
  const pending = computed(() => attempt.value?.status === 'pending')
  const inputError = ref('')
  const lifetime = new AbortController()

  async function checkStatus() {
    for (const delay of statusRetryDelays) {
      if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay))
      if (lifetime.signal.aborted) return
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(statusTimeoutMs)])
        const response = await request(endpoint + '/status', { signal, cache: 'no-store' })
        if (response.ok) {
          const status = await response.json()
          if (!lifetime.signal.aborted) ready.value = status?.ready === true
          return
        }
        if (![502, 503, 504].includes(response.status)) return
      } catch {
        // Network errors and timeouts can recover on a later check.
      }
    }
  }

  async function ask(text: string) {
    attempt.value = { question: text, status: 'pending' }
    const fail = (message: string) => { attempt.value = { question: text, status: 'failed', message } }
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    const signal = AbortSignal.any([lifetime.signal, deadline.signal])
    try {
      const response = await request(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        signal, body: requestBody(turns.value, text),
      })
      if (response.status === 504) {
        fail(timedOut)
        return
      }
      const result = await response.json()
      if (!response.ok || typeof result?.answer !== 'string') {
        fail(typeof result?.error === 'string' && result.error.trim() ? result.error : unavailable)
        return
      }
      if (!result.answer.trim()) {
        fail('展示助手未返回回答，请重试。')
        return
      }
      turns.value.push({
        question: text,
        answer: result.answer,
        asOf: typeof result.as_of === 'string' ? result.as_of : null,
        modelIds: Array.isArray(result.model_ids)
          ? result.model_ids.filter((id: unknown) => typeof id === 'string')
          : [],
      })
      attempt.value = null
    } catch {
      if (!lifetime.signal.aborted) fail(deadline.signal.aborted ? timedOut : unavailable)
    } finally {
      clearTimeout(timer)
    }
  }

  async function send() {
    const text = question.value.trim()
    if (!text || pending.value) return
    if ([...text].length > 500) {
      inputError.value = '问题最多 500 字。'
      return
    }
    inputError.value = ''
    question.value = ''
    await ask(text)
  }

  async function retry() {
    if (attempt.value?.status !== 'failed') return
    inputError.value = ''
    await ask(attempt.value.question)
  }

  return { ready, question, turns, attempt, pending, inputError, checkStatus, send, retry, dispose: () => lifetime.abort() }
}
