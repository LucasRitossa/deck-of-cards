// Multiplayer server for deck-of-cards with host-controlled "private hands".
//
// Card faces (rank/suit) are filtered server-side per client: when the host
// enables private hands, a client never receives the face of a card that is
// in another player's hand, so it cannot be revealed by inspecting traffic
// or the DOM.
//
// Usage: node multiplayer/server.js   (PORT env var, default 8080)

'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const WebSocket = require('ws')

const PORT = Number(process.env.PORT) || 8080
const ROOT = path.join(__dirname, '..')
const PUBLIC = path.join(__dirname, 'public')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json'
}

// ---------------------------------------------------------------------------
// Static files: serve multiplayer/public first, then the repo root
// (for /dist/deck.js, /example/example.css, /example/faces/*).
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  let urlPath
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  } catch (e) {
    res.writeHead(400).end('bad request')
    return
  }
  if (urlPath === '/') urlPath = '/index.html'

  const candidates = [path.join(PUBLIC, urlPath), path.join(ROOT, urlPath)]
  for (const file of candidates) {
    // path traversal guard
    if (file !== PUBLIC && file !== ROOT &&
        !file.startsWith(PUBLIC + path.sep) && !file.startsWith(ROOT + path.sep)) continue
    let stat
    try { stat = fs.statSync(file) } catch (e) { continue }
    if (!stat.isFile()) continue
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' })
    fs.createReadStream(file).pipe(res)
    return
  }
  res.writeHead(404).end('not found')
})

// ---------------------------------------------------------------------------
// Game state
// ---------------------------------------------------------------------------

let privateHands = true // hands hidden from other players unless host turns it off
let zTop = 52
let cards = freshDeck() // id -> {id, rank, suit, x, y, z, faceUp, owner}

const players = new Map() // playerId -> {id, name, ws, joined}
const hands = new Map() // playerId -> [cardId, ...] (order = take order)
let hostId = null
let joinCounter = 0

function freshDeck () {
  // The mapping id -> (rank, suit) is the secret the whole feature protects,
  // so it is re-randomized on every shuffle.
  const faces = []
  for (let i = 0; i < 52; i++) faces.push(i)
  for (let i = faces.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1)
    ;[faces[i], faces[j]] = [faces[j], faces[i]]
  }
  zTop = 52
  return faces.map((f, id) => ({
    id,
    rank: f % 13 + 1,
    suit: f / 13 | 0,
    x: -(id / 4) / 2,
    y: -(id / 4) / 2,
    z: id,
    faceUp: false,
    owner: null
  }))
}

function canSee (card, playerId) {
  if (card.owner === playerId) return true
  if (card.owner !== null) return !privateHands
  return card.faceUp
}

function viewFor (playerId) {
  return {
    type: 'state',
    you: playerId,
    host: hostId,
    privateHands,
    players: [...players.values()]
      .sort((a, b) => a.joined - b.joined)
      .map(p => ({ id: p.id, name: p.name })),
    hands: Object.fromEntries([...hands.entries()]),
    cards: cards.map(c => ({
      id: c.id,
      x: c.x,
      y: c.y,
      z: c.z,
      faceUp: c.faceUp,
      owner: c.owner,
      rank: canSee(c, playerId) ? c.rank : null,
      suit: canSee(c, playerId) ? c.suit : null
    }))
  }
}

function broadcastState () {
  for (const p of players.values()) send(p.ws, viewFor(p.id))
}

function relay (msg, exceptId) {
  const str = JSON.stringify(msg)
  for (const p of players.values()) {
    if (p.id !== exceptId && p.ws.readyState === WebSocket.OPEN) p.ws.send(str)
  }
}

function send (ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

// ---------------------------------------------------------------------------
// WebSocket protocol
// ---------------------------------------------------------------------------

const wss = new WebSocket.Server({ server, path: '/ws' })

wss.on('connection', (ws) => {
  let me = null

  ws.on('message', (data) => {
    let msg
    try { msg = JSON.parse(data) } catch (e) { return }
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'hello') {
      if (me) return
      const id = crypto.randomBytes(4).toString('hex')
      const name = String(msg.name || '').slice(0, 24).trim() || 'Player ' + (joinCounter + 1)
      me = { id, name, ws, joined: joinCounter++ }
      players.set(id, me)
      hands.set(id, [])
      if (hostId === null) hostId = id
      broadcastState()
      return
    }
    if (!me) return

    const card = Number.isInteger(msg.id) ? cards[msg.id] : null

    switch (msg.type) {
      case 'move': // live drag of a table card; cheap relay, no visibility change
        if (!card || card.owner !== null) return
        if (!isFinite(msg.x) || !isFinite(msg.y)) return
        card.x = Number(msg.x)
        card.y = Number(msg.y)
        relay({ type: 'move', id: card.id, x: card.x, y: card.y, z: card.z }, me.id)
        return

      case 'lift': // bring to front when a drag starts
        if (!card || card.owner !== null) return
        card.z = ++zTop
        relay({ type: 'move', id: card.id, x: card.x, y: card.y, z: card.z }, me.id)
        return

      case 'flip': // tap a table card
        if (!card || card.owner !== null) return
        card.faceUp = !card.faceUp
        card.z = ++zTop
        broadcastState()
        return

      case 'take': // drag a table card into my hand
        if (!card || card.owner !== null) return
        card.owner = me.id
        card.faceUp = false
        hands.get(me.id).push(card.id)
        broadcastState()
        return

      case 'play': { // drag a card out of my hand onto the table
        if (!card || card.owner !== me.id) return
        if (!isFinite(msg.x) || !isFinite(msg.y)) return
        card.owner = null
        card.faceUp = msg.faceDown ? false : true
        card.x = Number(msg.x)
        card.y = Number(msg.y)
        card.z = ++zTop
        const hand = hands.get(me.id)
        hand.splice(hand.indexOf(card.id), 1)
        broadcastState()
        return
      }

      // ------------------------- host-only actions -------------------------

      case 'setPrivate':
        if (me.id !== hostId) return
        privateHands = !!msg.on
        broadcastState()
        return

      case 'shuffle': // gather everything back into a fresh, secret deck
        if (me.id !== hostId) return
        cards = freshDeck()
        for (const hand of hands.values()) hand.length = 0
        broadcastState()
        return

      case 'deal': { // deal n cards from the top of the deck to each player
        if (me.id !== hostId) return
        const n = Math.min(Number(msg.n) || 0, 13)
        const pool = cards
          .filter(c => c.owner === null && !c.faceUp)
          .sort((a, b) => b.z - a.z)
        const order = [...players.values()].sort((a, b) => a.joined - b.joined)
        for (let round = 0; round < n; round++) {
          for (const p of order) {
            const c = pool.shift()
            if (!c) break
            c.owner = p.id
            hands.get(p.id).push(c.id)
          }
        }
        broadcastState()
        return
      }
    }
  })

  ws.on('close', () => {
    if (!me) return
    players.delete(me.id)
    // return the player's cards to the table, face down
    const hand = hands.get(me.id) || []
    hand.forEach((cardId, i) => {
      const c = cards[cardId]
      c.owner = null
      c.faceUp = false
      c.x = -60 + i * 20
      c.y = 0
      c.z = ++zTop
    })
    hands.delete(me.id)
    if (hostId === me.id) {
      const oldest = [...players.values()].sort((a, b) => a.joined - b.joined)[0]
      hostId = oldest ? oldest.id : null
    }
    broadcastState()
  })
})

server.listen(PORT, () => {
  console.log('deck-of-cards multiplayer listening on http://0.0.0.0:' + PORT)
})
