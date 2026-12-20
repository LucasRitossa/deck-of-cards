// Smoke test for the multiplayer server's private-hands feature.
// Usage: node multiplayer/smoke-test.js

'use strict'

const { spawn } = require('child_process')
const path = require('path')
const WebSocket = require('ws')

const PORT = 18423
let failures = 0

function assert (cond, label) {
  console.log((cond ? '  ok  ' : '  FAIL') + ' - ' + label)
  if (!cond) failures++
}

function client (name) {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws')
  const c = { ws, state: null, name }
  ws.on('message', (d) => {
    const msg = JSON.parse(d)
    if (msg.type === 'state') c.state = msg
  })
  return new Promise((resolve) => {
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'hello', name }))
      resolve(c)
    })
  })
}

const send = (c, msg) => c.ws.send(JSON.stringify(msg))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const card = (c, id) => c.state.cards.find((x) => x.id === id)

async function main () {
  const server = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore'
  })
  await sleep(600)

  try {
    const a = await client('Alice')
    const b = await client('Bob')
    await sleep(300)

    assert(a.state && a.state.host === a.state.you, 'first client becomes host')
    assert(b.state && b.state.host !== b.state.you, 'second client is not host')
    assert(a.state.privateHands === true, 'private hands is ON by default')
    assert(a.state.cards.every((c) => c.rank === null), 'fresh deck is all face-down, no faces leaked')

    send(b, { type: 'take', id: 5 })
    await sleep(200)
    assert(card(b, 5).owner === b.state.you && card(b, 5).rank !== null, 'Bob sees his own taken card')
    assert(card(a, 5).rank === null && card(a, 5).suit === null, 'default private mode: Alice cannot see Bob\'s card face')

    send(b, { type: 'setPrivate', on: false })
    await sleep(200)
    assert(a.state.privateHands === true, 'non-host cannot toggle private hands')

    send(a, { type: 'setPrivate', on: false })
    await sleep(200)
    assert(a.state.privateHands === false, 'host toggles private hands off')
    assert(card(a, 5).rank !== null, 'open mode: Alice sees Bob\'s hand card')

    send(a, { type: 'setPrivate', on: true })
    await sleep(200)
    assert(card(a, 5).rank === null, 'host toggles private back on, Bob\'s card hidden again')
    assert(card(b, 5).rank !== null, 'private mode: Bob still sees his own card')

    send(a, { type: 'flip', id: 7 })
    await sleep(200)
    assert(card(a, 7).rank !== null && card(b, 7).rank !== null, 'flipped table card is visible to everyone')

    send(b, { type: 'play', id: 5, x: 10, y: 20 })
    await sleep(200)
    assert(card(a, 5).owner === null && card(a, 5).rank !== null, 'played card lands face-up for everyone')

    send(a, { type: 'deal', n: 5 })
    await sleep(200)
    assert(a.state.hands[a.state.you].length === 5 && a.state.hands[b.state.you].length === 5, 'deal 5 gives each player 5 cards')
    const bobsCard = a.state.hands[b.state.you][0]
    assert(card(a, bobsCard).rank === null, 'dealt cards stay hidden from other players')
    assert(card(b, bobsCard).rank !== null, 'dealt cards visible to their owner')

    send(a, { type: 'move', id: bobsCard, x: 1, y: 1 })
    await sleep(200)
    assert(card(b, bobsCard).owner === b.state.you, 'cannot move cards in someone\'s hand')

    send(a, { type: 'setPrivate', on: false })
    await sleep(200)
    assert(card(a, bobsCard).rank !== null, 'toggling private off reveals hands again')

    send(a, { type: 'shuffle' })
    await sleep(200)
    assert(b.state.cards.every((c) => c.rank === null && c.owner === null), 'shuffle resets and hides everything')

    a.ws.close()
    b.ws.close()
  } finally {
    server.kill()
  }

  console.log(failures === 0 ? '\nall checks passed' : '\n' + failures + ' check(s) FAILED')
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => { console.error(e); process.exit(1) })
