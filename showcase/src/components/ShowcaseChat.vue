<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

type Message = { role: 'user' | 'assistant'; text: string }
const endpoint = '/api/v1/showcase/chat'
const ready = ref(false)
const open = ref(false)
const pending = ref(false)
const question = ref('')
const history = ref<Message[]>([])
const activeQuestion = ref('')
const error = ref('')
const transcript = ref<HTMLElement | null>(null)
const input = ref<HTMLTextAreaElement | null>(null)
const entry = ref<HTMLButtonElement | null>(null)
const abort = new AbortController()

onMounted(async () => {
  try {
    const response = await fetch(endpoint + '/status', { signal: abort.signal, cache: 'no-store' })
    if (response.ok) ready.value = (await response.json()).ready === true
  } catch {
    // The shelf remains usable when the assistant is unavailable.
  }
})
onBeforeUnmount(() => abort.abort())

async function scrollToLatest() {
  await nextTick()
  if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight
}

async function toggle() {
  open.value = !open.value
  await nextTick()
  if (open.value) {
    input.value?.focus()
    await scrollToLatest()
  } else entry.value?.focus()
}

function requestBody(text: string) {
  // Keep recent context within the proxy's 16 KiB JSON body limit.
  const context = history.value.slice(-20).map(message => {
    const chars = [...message.text]
    return message.role === 'assistant' && chars.length > 1000
      ? { ...message, text: chars.slice(0, 1000).join('') + '…' } : message
  })
  let body = JSON.stringify({ history: context, question: text })
  const encoder = new TextEncoder()
  while (encoder.encode(body).length > 16 * 1024 && context.length) {
    context.splice(0, 2)
    body = JSON.stringify({ history: context, question: text })
  }
  return body
}

async function send() {
  const text = question.value.trim()
  if (!text || pending.value) return
  if ([...text].length > 500) {
    error.value = '问题最多 500 字。'
    return
  }
  pending.value = true
  activeQuestion.value = text
  error.value = ''
  question.value = ''
  void scrollToLatest()

  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: abort.signal, body: requestBody(text),
    })
    const result = await response.json()
    if (!response.ok || typeof result.answer !== 'string') {
      error.value = typeof result.error === 'string' ? result.error : '展示助手暂时不可用。'
      return
    }
    history.value.push({ role: 'user', text }, { role: 'assistant', text: result.answer })
    activeQuestion.value = ''
  } catch {
    if (!abort.signal.aborted) error.value = '展示助手暂时不可用。'
  } finally {
    pending.value = false
    void scrollToLatest()
  }
}
</script>

<template>
  <div v-if="ready" class="chat">
    <section v-if="open" id="showcase-chat" class="chat-panel" aria-labelledby="chat-title" @keydown.esc="toggle">
      <header class="chat-heading">
        <h2 id="chat-title">货架助手</h2>
        <button type="button" class="button" @click="toggle">关闭</button>
      </header>
      <div ref="transcript" class="chat-transcript" role="log" aria-live="polite" aria-label="对话记录">
        <p v-for="(message, index) in history" :key="index" :class="['chat-message', message.role]">
          <span class="chat-role">{{ message.role === 'user' ? '你' : '货架助手' }}</span>{{ message.text }}
        </p>
        <p v-if="activeQuestion" class="chat-message user"><span class="chat-role">你</span>{{ activeQuestion }}</p>
        <p v-if="pending" class="chat-status" role="status">正在查询货架…</p>
        <p v-if="error" class="chat-status" role="alert">{{ error }}</p>
      </div>
      <form class="chat-form" @submit.prevent="send">
        <textarea ref="input" v-model="question" rows="2" aria-label="货架问题" placeholder="输入货架问题"></textarea>
        <button class="btn btn-primary" type="submit" :disabled="pending || !question.trim()">发送</button>
      </form>
    </section>
    <button ref="entry" class="btn btn-primary chat-entry" type="button" :aria-expanded="open"
      aria-controls="showcase-chat" :hidden="open" @click="toggle">问货架助手</button>
  </div>
</template>

<style scoped>
.chat {
  position: fixed;
  z-index: 8;
  inset-inline-end: max(12px, env(safe-area-inset-right));
  inset-block-end: max(12px, env(safe-area-inset-bottom));
}
.chat-panel {
  display: flex;
  flex-direction: column;
  width: min(390px, calc(100vw - 32px));
  height: min(480px, calc(100dvh - 32px));
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--surface);
  box-shadow: 0 12px 40px #02091cab;
  overflow: hidden;
}
.chat-heading, .chat-form {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px;
}
.chat-heading { border-bottom: 1px solid var(--line); }
.chat-heading h2 { font-size: 16px; }
.chat-transcript {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 12px;
  overflow-wrap: anywhere;
}
.chat-message {
  margin: 0 0 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--bg);
  white-space: pre-wrap;
}
.chat-message.user { margin-inline-start: 20px; }
.chat-role { display: block; color: var(--accent); font-size: 12px; }
.chat-status { color: var(--muted); }
.chat-form { border-top: 1px solid var(--line); }
.chat-form textarea {
  flex: 1;
  min-width: 0;
  resize: none;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 8px;
  background: var(--bg);
  color: var(--ink);
  font: inherit;
  font-size: 16px;
}
.chat-form .btn, .chat-entry { min-height: 42px; padding-inline: 14px; white-space: nowrap; }
.chat-form .btn:disabled { opacity: .55; cursor: default; }
</style>
