#!/usr/bin/env node
/**
 * 本机假板（只为演示"不用真板也能跑通"，勿用于生产）。
 *
 *   node fake-board.mjs 18999
 *
 * 实现两个最小约定：
 *   GET  /messages?since=<id>  →  id 更大的消息数组
 *   POST /send                 →  追加一条，返回 {id}
 * 外加一个 /health。
 *
 * 预置三条示例消息：一条定向 me、一条广播、一条发给别人（用来验证过滤）。
 */
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 18999)
let seq = 0
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19)
const messages = []
const add = (m) => {
  const item = { id: ++seq, ts: now(), ...m }
  messages.push(item)
  return item
}

add({ from: 'planner', to: 'me', type: 'job', text: '第一个任务：把 A 做完\n（这是发给 me 的定向件）' })
add({ from: 'planner', to: 'all', type: 'notice', text: '广播：今天 14:00 停机维护约 12 秒' })
add({ from: 'executor', to: 'other', type: 'notice', text: '这条不是发给 me 的，客户端应当过滤掉' })

const json = (res, code, obj) => {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${port}`)

  if (req.method === 'GET' && u.pathname === '/health') return json(res, 200, { ok: true, count: messages.length, service: 'fake-board' })

  if (req.method === 'GET' && u.pathname === '/messages') {
    const since = Number(u.searchParams.get('since') ?? 0) || 0
    return json(res, 200, messages.filter((m) => m.id > since))
  }

  if (req.method === 'POST' && u.pathname === '/send') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    let payload
    try { payload = JSON.parse(raw) } catch { return json(res, 400, { error: 'bad json' }) }
    const item = add({
      from: String(payload.from ?? '?'),
      to: String(payload.to ?? 'all'),
      type: String(payload.type ?? 'notice'),
      text: String(payload.text ?? ''),
    })
    return json(res, 200, { ok: true, id: item.id })
  }

  json(res, 404, { error: 'not found' })
})

server.listen(port, '127.0.0.1', () => {
  console.log(`fake-board 已启动：http://127.0.0.1:${port}  预置 ${messages.length} 条消息`)
})
