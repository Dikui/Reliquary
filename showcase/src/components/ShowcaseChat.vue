<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { presentChatAnswer, useShowcaseChat } from '../data/chat'
import type { ShelfModel } from '../data/shelf'

const props = defineProps<{ models: readonly ShelfModel[] }>()
const emit = defineEmits<{ openModel: [id: string] }>()
const { ready, question, turns, attempt, pending, inputError, checkStatus, send, retry, dispose } = useShowcaseChat()
const visibleTurns = computed(() => turns.value.map(turn => ({
  question: turn.question,
  asOf: turn.asOf,
  ...presentChatAnswer(turn, props.models),
})))
const open = ref(false)
const transcript = ref<HTMLElement | null>(null)
const input = ref<HTMLTextAreaElement | null>(null)
const entry = ref<HTMLButtonElement | null>(null)

onMounted(checkStatus)
onBeforeUnmount(dispose)
watch(attempt, scrollToLatest, { flush: 'post' })

function scrollToLatest() {
  if (transcript.value) transcript.value.scrollTop = transcript.value.scrollHeight
}

async function toggle() {
  open.value = !open.value
  await nextTick()
  if (open.value) {
    input.value?.focus()
    scrollToLatest()
  } else entry.value?.focus()
}

function openModel(id: string) {
  open.value = false
  emit('openModel', id)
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
        <template v-for="(turn, index) in visibleTurns" :key="index">
          <p class="chat-message user"><span class="chat-role">你</span>{{ turn.question }}</p>
          <div class="chat-message">
            <span class="chat-role">货架助手</span>
            <p class="chat-answer"><template v-for="(part, partIndex) in turn.parts" :key="partIndex">
              <a v-if="part.modelId" href="#detail-title" @click.prevent="openModel(part.modelId)">{{ part.text }}</a>
              <template v-else>{{ part.text }}</template>
            </template></p>
            <div v-if="turn.relatedModels.length" class="chat-related">
              <span>相关型号</span>
              <ul>
                <li v-for="model in turn.relatedModels" :key="model.id">
                  <a href="#detail-title" @click.prevent="openModel(model.id)">{{ model.name }}</a>
                </li>
              </ul>
            </div>
            <p class="chat-data-time">
              <template v-if="turn.date">数据截至 <time :datetime="turn.asOf ?? undefined">{{ turn.date }}</time></template>
              <template v-else>数据时间未提供</template>
            </p>
          </div>
        </template>
        <p v-if="attempt" class="chat-message user"><span class="chat-role">你</span>{{ attempt.question }}</p>
        <p v-if="pending" class="chat-status" role="status">正在查询货架…</p>
        <div v-if="attempt?.status === 'failed'" class="chat-retry">
          <p class="chat-status" role="alert">{{ attempt.message }}</p>
          <button class="button" type="button" @click="retry">重试</button>
        </div>
      </div>
      <p v-if="inputError" class="chat-input-error" role="alert">{{ inputError }}</p>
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
  --bg: #f5f8fc;
  --surface: #fff;
  --line: #cdd8e5;
  --ink: #172a43;
  --muted: #4a5e76;
  --accent: #1a57a4;
  color: var(--ink);
  color-scheme: light;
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
  box-shadow: 0 12px 40px #02091c52;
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
}
.chat-message.user { margin-inline-start: 20px; background: #e9f2ff; }
.chat-message.user, .chat-answer { white-space: pre-wrap; }
.chat-role { display: block; color: var(--accent); font-size: 12px; }
.chat-message a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
.chat-message a:hover { color: #123d75; }
.chat-related { margin-top: 8px; font-size: 13px; }
.chat-related ul { display: flex; flex-wrap: wrap; gap: 4px 12px; list-style: none; padding: 0; margin: 2px 0 0; }
.chat-related li { min-width: 0; max-width: 100%; }
.chat-data-time { margin-top: 8px; font-size: 12px; }
.chat-status, .chat-data-time, .chat-related { color: var(--muted); }
.chat-retry { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
.chat .button { background: var(--surface); border-color: var(--line); color: var(--ink); }
.chat .button:hover:not(:disabled) { background: var(--bg); border-color: var(--accent); }
.chat-input-error { padding: 0 12px 6px; color: #9a291d; }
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
.chat .btn-primary { min-height: 42px; padding-inline: 14px; border-radius: 8px; color: white; background: var(--accent); }
.chat .btn-primary:hover:not(:disabled) { background: #123d75; }
.chat-form .btn:disabled { opacity: .55; cursor: default; }
</style>
