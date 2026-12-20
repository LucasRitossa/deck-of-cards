/* global Deck, WebSocket, location, localStorage */

// Multiplayer client. All card state is authoritative on the server; this
// file renders the personalized view it receives. Cards whose face the
// server hid (rank === null) are rendered as backs — the face is never
// present in the DOM or in traffic.

(function () {
  'use strict'

  var HAND_ZONE_H = 130 // keep in sync with #hand-zone in multi.css
  var TAP_MS = 250
  var TAP_DIST = 8

  var $container = document.getElementById('container')
  var $topbar = document.getElementById('topbar')
  var $status = document.getElementById('status')

  var $deck = document.createElement('div')
  $deck.classList.add('deck')
  $container.appendChild($deck)

  // ---- topbar ----
  var $name = document.createElement('span')
  $name.style.cssText = 'color:#fff;font-size:0.75rem;margin:0 0.6rem;font-family:Open Sans,sans-serif;'
  var $private = button('Private hands: OFF')
  var $shuffle = button('Shuffle & reset')
  var $deal = button('Deal 5')
  $topbar.appendChild($name)
  $topbar.appendChild($private)
  $topbar.appendChild($shuffle)
  $topbar.appendChild($deal)

  function button (text) {
    var b = document.createElement('button')
    b.textContent = text
    return b
  }

  // ---- connection ----
  var playerName = localStorage.getItem('deckName') || ''
  if (!playerName) {
    playerName = (window.prompt('Your name?') || '').trim()
    if (playerName) localStorage.setItem('deckName', playerName)
  }

  var state = null
  var cardsById = {}
  var dragging = null // card id being dragged locally
  var labels = []

  var proto = location.protocol === 'https:' ? 'wss://' : 'ws://'
  var ws = new WebSocket(proto + location.host + '/ws')

  ws.onopen = function () {
    ws.send(JSON.stringify({ type: 'hello', name: playerName }))
  }
  ws.onclose = function () {
    $status.innerHTML = '<span class="pill private">disconnected — reload to rejoin</span>'
  }
  ws.onmessage = function (e) {
    var msg = JSON.parse(e.data)
    if (msg.type === 'state') {
      state = msg
      applyState()
    } else if (msg.type === 'move') {
      var entry = cardsById[msg.id]
      if (!entry || dragging === msg.id) return
      entry.view.x = msg.x
      entry.view.y = msg.y
      entry.view.z = msg.z
      place(entry.card, msg.x, msg.y, msg.z, false)
    }
  }

  function sendMsg (msg) {
    if (ws.readyState === 1) ws.send(JSON.stringify(msg))
  }

  // ---- host controls ----
  $private.addEventListener('click', function () {
    if (!state || state.you !== state.host) return
    sendMsg({ type: 'setPrivate', on: !state.privateHands })
  })
  $shuffle.addEventListener('click', function () {
    if (!state || state.you !== state.host) return
    sendMsg({ type: 'shuffle' })
  })
  $deal.addEventListener('click', function () {
    if (!state || state.you !== state.host) return
    sendMsg({ type: 'deal', n: 5 })
  })

  // ---- geometry: card space has (0,0) at the deck origin (viewport center,
  // pushed down 1.5rem by #container's CSS) ----
  function originX () { return window.innerWidth / 2 }
  function originY () { return window.innerHeight / 2 + 24 }
  function toCardX (clientX) { return clientX - originX() }
  function toCardY (clientY) { return clientY - originY() }

  function place (card, x, y, z, animate) {
    card.$el.style.zIndex = z
    if (animate) {
      card.animateTo({ delay: 0, duration: 250, x: x, y: y })
    } else {
      card.x = x
      card.y = y
      card.$el.style[Deck.prefix('transform')] = Deck.translate(x + 'px', y + 'px')
    }
  }

  // ---- rendering ----
  function applyState () {
    var isHost = state.you === state.host

    $private.style.display = isHost ? '' : 'none'
    $shuffle.style.display = isHost ? '' : 'none'
    $deal.style.display = isHost ? '' : 'none'
    $private.textContent = 'Private hands: ' + (state.privateHands ? 'ON' : 'OFF')
    $private.className = state.privateHands ? 'on' : ''

    var meName = nameOf(state.you)
    $name.textContent = meName + (isHost ? ' (host)' : '')
    $status.innerHTML =
      '<span class="pill">' + esc(state.players.length) + ' player' + (state.players.length === 1 ? '' : 's') + '</span>' +
      (isHost ? '' : '<span class="pill">host: ' + esc(nameOf(state.host)) + '</span>') +
      (state.privateHands ? '<span class="pill private">private hands: you can only see your own cards</span>' : '<span class="pill">open hands: everyone sees all cards</span>')

    state.cards.forEach(function (cv) {
      var entry = cardsById[cv.id]
      if (!entry) {
        var card = Deck.Card(0)
        card.setSide('back')
        card.mount($deck)
        entry = cardsById[cv.id] = { card: card, view: cv }
        attachInput(entry)
      }
      entry.view = cv

      // face: only ever shown when the server sent it
      if (cv.rank !== null && (cv.faceUp || cv.owner !== null)) {
        entry.card.rank = cv.rank
        entry.card.suit = cv.suit
        entry.card.setSide('front')
      } else {
        entry.card.setSide('back')
      }
    })

    layout()
  }

  function layout () {
    if (!state) return
    var me = state.you
    var others = state.players.filter(function (p) { return p.id !== me })

    // table cards + my hand + other hands
    state.cards.forEach(function (cv) {
      if (dragging === cv.id) return
      var entry = cardsById[cv.id]
      if (cv.owner === null) {
        place(entry.card, cv.x, cv.y, cv.z, true)
      }
    })

    // my hand: fanned row inside the hand zone
    var myHand = state.hands[me] || []
    var spacing = Math.min(70, (window.innerWidth - 120) / Math.max(myHand.length, 1))
    myHand.forEach(function (id, i) {
      if (dragging === id) return
      var entry = cardsById[id]
      var x = (i - (myHand.length - 1) / 2) * spacing
      var y = window.innerHeight / 2 - 24 - HAND_ZONE_H / 2 - 10
      place(entry.card, x, y, 2000 + i, true)
    })

    // other players: compact rows along the top, with name labels
    labels.forEach(function (l) { $container.removeChild(l) })
    labels = []
    others.forEach(function (p, k) {
      var hand = state.hands[p.id] || []
      var cx = (k + 1) / (others.length + 1) * window.innerWidth - originX()
      var cy = -originY() + 110
      hand.forEach(function (id, i) {
        if (dragging === id) return
        place(cardsById[id].card, cx + (i - (hand.length - 1) / 2) * 20, cy, 1000 + i, true)
      })
      var label = document.createElement('div')
      label.className = 'player-label'
      label.textContent = nameOf(p.id) + (p.id === state.host ? ' (host)' : '')
      var count = document.createElement('span')
      count.className = 'count'
      count.textContent = ' · ' + hand.length
      label.appendChild(count)
      label.style.left = (cx) + 'px'
      label.style.top = (cy + 55) + 'px'
      $container.appendChild(label)
      labels.push(label)
    })
  }

  function nameOf (id) {
    for (var i = 0; i < state.players.length; i++) {
      if (state.players[i].id === id) return state.players[i].name
    }
    return '?'
  }

  function esc (v) { return String(v).replace(/[<>&]/g, '') }

  window.addEventListener('resize', layout)

  // ---- input: drag, tap-to-flip, drop into hand ----
  function attachInput (entry) {
    var $el = entry.card.$el

    $el.addEventListener('mousedown', onDown)
    $el.addEventListener('touchstart', onDown)

    function onDown (e) {
      var cv = entry.view
      if (cv.owner !== null && cv.owner !== state.you) return // not yours
      e.preventDefault()

      var start = point(e)
      var startTime = Date.now()
      var startX = entry.card.x
      var startY = entry.card.y
      var moved = false
      var lastSend = 0
      var touch = e.type === 'touchstart'

      dragging = cv.id
      $el.style.zIndex = 99999
      if (cv.owner === null) sendMsg({ type: 'lift', id: cv.id })

      var moveEv = touch ? 'touchmove' : 'mousemove'
      var upEv = touch ? 'touchend' : 'mouseup'
      window.addEventListener(moveEv, onMove)
      window.addEventListener(upEv, onUp)

      function onMove (e2) {
        var p = point(e2)
        var dx = p.x - start.x
        var dy = p.y - start.y
        if (Math.abs(dx) > TAP_DIST || Math.abs(dy) > TAP_DIST) moved = true
        entry.card.x = startX + dx
        entry.card.y = startY + dy
        entry.card.$el.style[Deck.prefix('transform')] =
          Deck.translate(entry.card.x + 'px', entry.card.y + 'px')
        if (cv.owner === null && Date.now() - lastSend > 40) {
          lastSend = Date.now()
          sendMsg({ type: 'move', id: cv.id, x: entry.card.x, y: entry.card.y })
        }
      }

      function onUp (e2) {
        window.removeEventListener(moveEv, onMove)
        window.removeEventListener(upEv, onUp)
        dragging = null

        var p = point(e2.changedTouches ? e2 : e2)
        var inHandZone = p.y > window.innerHeight - HAND_ZONE_H

        if (!moved && Date.now() - startTime < TAP_MS) {
          if (cv.owner === null) sendMsg({ type: 'flip', id: cv.id })
          else layout()
          return
        }

        if (cv.owner === null) {
          if (inHandZone) {
            sendMsg({ type: 'take', id: cv.id })
          } else {
            sendMsg({ type: 'move', id: cv.id, x: entry.card.x, y: entry.card.y })
          }
        } else { // my hand card
          if (inHandZone) {
            layout() // snap back into the fan
          } else {
            sendMsg({ type: 'play', id: cv.id, x: entry.card.x, y: entry.card.y })
          }
        }
      }
    }
  }

  function point (e) {
    if (e.touches && e.touches.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY }
    if (e.changedTouches && e.changedTouches.length) return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY }
    return { x: e.clientX, y: e.clientY }
  }
})()
