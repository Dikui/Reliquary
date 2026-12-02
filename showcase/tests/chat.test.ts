import assert from 'node:assert/strict'
import { test } from 'node:test'
import { presentChatAnswer, useShowcaseChat } from '../src/data/chat'

const answer = { answer: '测试型号在日本可售。', as_of: '2026-11-25T23:50:00-05:00', model_ids: ['model-a'] }

// 任务单 03。用假的 fetch 响应替代助手 HTTP 接口。
test('发送时显示当前问题和等待状态，成功后保留问答和响应元数据', async () => {
  const requests: unknown[] = []
  let respond!: (response: Response) => void
  const response = new Promise<Response>(resolve => { respond = resolve })
  const chat = useShowcaseChat((_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return response
  })

  chat.question.value = '  日本能卖吗？  '
  const sending = chat.send()
  assert.deepEqual(requests, [{ history: [], question: '日本能卖吗？' }])
  assert.deepEqual(chat.attempt.value, { question: '日本能卖吗？', status: 'pending' })
  assert.equal(chat.pending.value, true)
  assert.equal(chat.question.value, '')
  assert.deepEqual(chat.turns.value, [])

  respond(Response.json(answer))
  await sending
  assert.equal(chat.pending.value, false)
  assert.equal(chat.attempt.value, null)
  assert.deepEqual(chat.turns.value, [{
    question: '日本能卖吗？', answer: answer.answer, asOf: answer.as_of, modelIds: ['model-a'],
  }])
})

test('助手暂时不可用时保留已完成对话，并允许重试同一个问题', async () => {
  const calls: unknown[] = []
  const responses = [
    Response.json(answer),
    Response.json({ error: '模型暂时不可用，请稍后再试。' }, { status: 503 }),
    Response.json({ ...answer, answer: '澳洲也可售。' }),
  ]
  const chat = useShowcaseChat(async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)))
    return responses.shift()!
  })

  chat.question.value = '日本呢？'
  await chat.send()
  chat.question.value = '澳洲呢？'
  await chat.send()

  assert.deepEqual(chat.attempt.value, {
    question: '澳洲呢？', status: 'failed', message: '模型暂时不可用，请稍后再试。',
  })
  assert.deepEqual(chat.turns.value.map(turn => turn.answer), [answer.answer])

  chat.question.value = '德国呢？'
  const retrying = chat.retry()
  assert.deepEqual(chat.attempt.value, { question: '澳洲呢？', status: 'pending' })
  await chat.retry()
  await chat.send()
  await retrying
  assert.equal(chat.question.value, '德国呢？')
  assert.equal(chat.attempt.value, null)
  assert.deepEqual(chat.turns.value.map(turn => [turn.question, turn.answer]), [
    ['日本呢？', answer.answer],
    ['澳洲呢？', '澳洲也可售。'],
  ])
  const followUp = {
    history: [{ role: 'user', text: '日本呢？' }, { role: 'assistant', text: answer.answer }],
    question: '澳洲呢？',
  }
  assert.deepEqual(calls, [{ history: [], question: '日本呢？' }, followUp, followUp])
})

const timeoutMessage = '回答超时，请缩小问题范围后再试。'

test('网关返回非 JSON 的 504 时显示超时说明', async () => {
  const chat = useShowcaseChat(async () => new Response('Gateway Timeout', { status: 504 }))
  chat.question.value = '日本呢？'
  await chat.send()
  assert.deepEqual(chat.attempt.value, { question: '日本呢？', status: 'failed', message: timeoutMessage })
})

test('网络请求长时间无响应时退出等待并可重试', { timeout: 2_000 }, async () => {
  const chat = useShowcaseChat((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  }), 0)
  chat.question.value = '日本呢？'
  await chat.send()
  assert.deepEqual(chat.attempt.value, { question: '日本呢？', status: 'failed', message: timeoutMessage })
  assert.equal(chat.pending.value, false)
})

const models = [
  { id: 'model-a', name: 'Test.1+' },
  { id: 'model-b', name: 'Test B' },
]

test('只为本轮引用且当前快照能查到的型号生成正文链接', () => {
  const presented = presentChatAnswer({
    answer: 'test.1+可售，Test.1+-Pro、Test B 和 Test C 查不到。',
    asOf: '2026-11-25T23:50:00-05:00',
    modelIds: ['model-a', 'model-a', 'model-c'],
  }, models)
  assert.deepEqual(presented, {
    parts: [
      { text: 'test.1+', modelId: 'model-a' },
      { text: '可售，Test.1+-Pro、Test B 和 Test C 查不到。' },
    ],
    date: '2026-11-25',
    relatedModels: [],
  })
})

test('正文没有匹配的型号名时列出可打开的相关型号', () => {
  const presented = presentChatAnswer({
    answer: '有两个符合条件的型号。',
    asOf: null,
    modelIds: ['model-b', 'model-b', 'model-c', 'model-a'],
  }, models)
  assert.deepEqual(presented, {
    parts: [{ text: '有两个符合条件的型号。' }],
    date: '',
    relatedModels: [models[1], models[0]],
  })
})

test('正文只提到部分引用型号时，其他可打开的型号仍可从相关型号进入', () => {
  const presented = presentChatAnswer({
    answer: 'Test B 和另一个型号均符合条件。',
    asOf: null,
    modelIds: ['model-a', 'model-b', 'model-c'],
  }, models)
  assert.deepEqual(presented.parts[0], { text: 'Test B', modelId: 'model-b' })
  assert.deepEqual(presented.relatedModels, [models[0]])
})

test('空白回答提示重试，而“查不到”是正常回答', async () => {
  const responses = [
    Response.json({ answer: ' \n ', as_of: null, model_ids: [] }),
    Response.json({ answer: '货架上查不到这条信息。', as_of: null, model_ids: [] }),
  ]
  const chat = useShowcaseChat(async () => responses.shift()!)
  chat.question.value = '日本呢？'
  await chat.send()
  assert.deepEqual(chat.attempt.value, {
    question: '日本呢？', status: 'failed', message: '展示助手未返回回答，请重试。',
  })
  assert.deepEqual(chat.turns.value, [])
  await chat.retry()
  assert.equal(chat.attempt.value, null)
  assert.deepEqual(chat.turns.value, [{
    question: '日本呢？', answer: '货架上查不到这条信息。', asOf: null, modelIds: [],
  }])
})

test('连续对话保留页面上的历史，后续请求携带最近十轮纯文本问答', async () => {
  let body: { history: { role: string; text: string }[]; question: string } | undefined
  const chat = useShowcaseChat(async (_url, init) => {
    body = JSON.parse(String(init?.body))
    return Response.json(answer)
  })
  for (let turn = 1; turn <= 12; turn++) {
    chat.question.value = `问题 ${turn}`
    await chat.send()
  }
  assert.equal(chat.turns.value.length, 12)
  assert.equal(chat.turns.value[0].question, '问题 1')
  assert.deepEqual(body, {
    history: Array.from({ length: 10 }, (_item, i) => [
      { role: 'user', text: `问题 ${i + 2}` },
      { role: 'assistant', text: answer.answer },
    ]).flat(),
    question: '问题 12',
  })
})

test('首次检查只有已就绪的助手才显示入口', async () => {
  const unavailable = useShowcaseChat(async () => Response.json({ ready: false }, { status: 404 }))
  const available = useShowcaseChat(async () => Response.json({ ready: true }))
  await unavailable.checkStatus()
  await available.checkStatus()
  assert.equal(unavailable.ready.value, false)
  assert.equal(available.ready.value, true)
})

// 回归首屏状态检查超时。用假的 fetch 响应替代助手 HTTP 接口。
test('助手状态检查超时后重试，就绪后自动显示入口', { timeout: 2_000 }, async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const responses = [
    Response.json({ ready: false }, { status: 503 }),
    Response.json({ ready: true }),
  ]
  const chat = useShowcaseChat(async () => responses.shift()!)

  const checking = chat.checkStatus()
  await Promise.resolve()
  assert.equal(chat.ready.value, false)

  context.mock.timers.tick(3_000)
  await checking
  assert.equal(chat.ready.value, true)
})
