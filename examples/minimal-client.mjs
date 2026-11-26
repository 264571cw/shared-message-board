#!/usr/bin/env node
/**
 * 最小客户端（通用，无任何厂商绑定）。
 *
 * 用法：
 *   BOARD_URL=http://127.0.0.1:18999 BOARD_ME=me node minimal-client.mjs
 *
 * 环境变量：
 *   BOARD_URL    板地址（必填；不带结尾斜杠也行）
 *   BOARD_TOKEN  鉴权值（可选；有就用，头名按你的板自定，见下方 HEADER）
 *   BOARD_ME     本端名（默认 me）
 *   BOARD_STATE  水位文件（默认 ./board-state.json）
 *   BOARD_ACK=1  取到件后自动回执（默认只打印，不回帖）
 *
 * 板需要满足的两个约定（缺一不可）：
 *   GET  /messages?since=<id>  →  [{id, ts, from, to, type, text}]  （只返回 id 更大的）
 *   POST /send                 →  收 {from, to, type, text}，落盘并返回 {id}
 */
import { readFile, writeFile } from 'node:fs/promises'

const HEADER = 'x-auth-token' // ← 按你板子的鉴权头名改这一行
const url = (process.env.BOARD_URL ?? '').replace(/\/+$/, '')
const token = process.env.BOARD_TOKEN ?? ''
const me = process.env.BOARD_ME ?? 'me'
const statePath = process.env.BOARD_STATE ?? './board-state.json'

if (!url) {
  console.error('缺 BOARD_URL，例如 BOARD_URL=http://127.0.0.1:18999')
  process.exit(2)
}
const headers = token ? { [HEADER]: token } : {}

const readState = async () => {
  try { return JSON.parse(await readFile(statePath, 'utf8')) } catch { return { since: 0 } }
}
const saveState = (s) => writeFile(statePath, JSON.stringify(s, null, 2) + '\n')

async function pull(since) {
  const r = await fetch(`${url}/messages?since=${since}`, { headers })
  if (!r.ok) throw new Error(`GET /messages → HTTP ${r.status}`)
  const body = await r.json()
  return Array.isArray(body) ? body : (body.messages ?? [])
}

async function post(payload) {
  const r = await fetch(`${url}/send`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!r.ok) throw new Error(`POST /send → HTTP ${r.status} ${await r.text().catch(() => '')}`.trim())
  return r.json().catch(() => ({}))
}

const state = await readState()
const fresh = await pull(Number(state.since) || 0)

// 只管发给「我」和广播的；水位按全部已取件推进（否则会反复扫同一批）
const mine = fresh.filter((m) => !m.to || m.to === me || m.to === 'all')
for (const m of mine) {
  const line1 = String(m.text ?? '').split('\n')[0]
  console.log(`#${m.id} ${m.from ?? '?'}→${m.to ?? '?'} ${line1}`)
  if (process.env.BOARD_ACK === '1') {
    await post({ from: me, to: 'all', type: 'ack', re: m.id, text: `ACK #${m.id} [read] ← ${me}` })
  }
}

const maxId = fresh.reduce((n, m) => Math.max(n, Number(m.id) || 0), Number(state.since) || 0)
await saveState({ since: maxId, at: new Date().toISOString() })
console.log(`pulled=${fresh.length} mine=${mine.length} since ${state.since}→${maxId}`)
