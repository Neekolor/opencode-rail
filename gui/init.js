const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const WIN = 11
const ROW_H = 24
const HEAD_H = 49
const PAD = 14
const PAGE = Math.floor(WIN / 2)
// Cap in user messages per full load (100 per page).
const MAX_FETCH_MESSAGES = 5000
const MAX_FETCH_PAGES = Math.ceil(MAX_FETCH_MESSAGES / 100)
const FETCH_RETRY_BACKOFF_MS = 30000
const FETCH_RETRY_MAX = 3
const FETCH_EMPTY_COOLDOWN_MS = 1500
const JUMP_TIMEOUT_MS = 3000
const ROW_FLAG_SUFFIX = Array.from({ length: 16 }, (_, n) =>
  `${(n >> 3) & 1}:${(n >> 2) & 1}:${(n >> 1) & 1}:${n & 1}`,
)
const BUILD = "2027-01-02 20:23"

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const legacyFmtDate = (ts, localeId) => {
  const d = new Date(ts)
  return localeId.startsWith("zh")
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${MONTHS[d.getMonth()]} ${d.getDate()}`
}
// Prefer the host's localized month-day format so non-Latin month names and digits follow interface language.
const fmtDate = (ts, localeId, I18n) => {
  if (!ts) return ""
  try {
    const text = I18n && typeof I18n.Date === "function" ? I18n.Date(ts, "monthDay") : ""
    return text || legacyFmtDate(ts, localeId)
  } catch (e) {
    return legacyFmtDate(ts, localeId)
  }
}
const oneLine = (s) => (s || "").replace(/\s+/g, " ").trim()
const hashText = (s) => {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return h
}

const CELL = Object.freeze({ w: 39, h: ROW_H, justify: "end", align: "center", pr: 13 })
const ROW = Object.freeze({ h: ROW_H, pl: 4, pr: 12, gap: 6, align: "center", radius: 6, clip: true })
const ROW_TEXT = Object.freeze({
  grow: 1,
  shrink: true,
  minW: 0,
  truncate: true,
  noWrap: true,
  maxLines: 1,
  size: 12,
})

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Timeline = ctx.GetService("Timeline")
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")
  const POP_ID = "panel"
  let Popover = null
  try {
    Popover = ctx.GetService("Popover")
  } catch (e) {}

  // Persisted settings shared across windows; all four default to off.
  const SETTINGS_DEFAULT = { hoverDate: false, retainOnClose: false, hoverFullText: false, deepText: false }
  const normalizeSettings = (v) => {
    const s = { ...SETTINGS_DEFAULT }
    if (v && typeof v === "object") {
      if (typeof v.hoverDate === "boolean") s.hoverDate = v.hoverDate
      if (typeof v.hoverFullText === "boolean") s.hoverFullText = v.hoverFullText
      if (typeof v.deepText === "boolean") s.deepText = v.deepText
      if (typeof v.retainOnClose === "boolean") s.retainOnClose = v.retainOnClose
      // Migrate legacy inverted clearOnClose value.
      else if (typeof v.clearOnClose === "boolean") s.retainOnClose = !v.clearOnClose
    }
    return s
  }
  let settingsStore = null
  try {
    settingsStore = ctx.GetService("Store").Value("settings.v2", { ...SETTINGS_DEFAULT })
  } catch (e) {}
  let settings = { ...SETTINGS_DEFAULT }
  try {
    settings = normalizeSettings(settingsStore && settingsStore.Get())
  } catch (e) {}
  const saveSettings = () => {
    try {
      if (settingsStore)
        settingsStore.Set({
          hoverDate: !!settings.hoverDate,
          retainOnClose: !!settings.retainOnClose,
          hoverFullText: !!settings.hoverFullText,
          deepText: !!settings.deepText,
        })
    } catch (e) {}
  }
  try {
    // Changed payload isn't reliable on this host; re-read with Get().
    settingsStore &&
      settingsStore.Changed.Connect(() => {
        try {
          settings = normalizeSettings(settingsStore.Get())
        } catch (e) {}
        fire()
      })
  } catch (e) {}

  let localeId = "en"
  try {
    localeId = (I18n.Locale() && I18n.Locale().id) || "en"
  } catch (e) {}
  let localeGen = 0

  const changed = ctx.CreateSignal()
  const editor = ctx.CreateEditor("")

  let lastSid = ""
  let filterGen = 0
  let turns = []
  let allTurns = []
  let loadedUsers = []
  let apiUsers = []
  let apiSid = ""
  let fetching = false
  let fetchDirty = false
  let fetchToken = 0
  let filtered = []
  let queryText = ""
  let activeId = ""
  let anchorUserId = ""
  let activeUserId = ""
  let windowStart = 0
  let pinned = false
  let hoverOpen = false
  let focusOpen = false
  let hoverHandle = null
  let pageHandle = null
  let previewHandle = null
  let tipHandle = null
  let tipReadyId = ""
  // Last stable hovered row for the header date (180ms debounce).
  let stableHoverId = ""
  let stableHoverHandle = null
  let cardHover = false
  let previewId = ""
  let hoverRowId = ""
  let cursor = 0
  let firstVisible = 0
  let listTarget = -1
  // posTarget: desired first row (-1 = idle). listTarget: row requested from the host.
  let posTarget = -1
  let posRetry = 0
  let posBaseFirst = -1
  let openSeq = 0
  let lastListMode = ""
  let stripDown = null
  let stripPos = -1
  let stripMoveSeen = false
  let rowDrag = null
  let wheelAcc = 0
  let pageToken = 0
  let disposed = false

  let showSettings = false
  // Show the clear icon on click-in even with an empty query.
  let clearCue = false
  // Keeps clearCue suppressed briefly after Esc-clear so refocus doesn't re-show it.
  let clearCueSuppressUntil = 0
  let hoverBlocked = false
  // Strip and popover hover tracked separately while the popover covers the strip.
  let stripInside = false
  let panelInside = false
  let hoverSince = 0
  let primed = false
  let prevActiveIdx = -1
  let prevTurnCount = 0
  let jumpExpectId = ""
  let jumpSettling = false
  let jumpSettleHandle = null
  let jumpSettleNotBefore = 0
  let jumpDeadlineHandle = null
  let jumpDeadlineAt = 0
  let jumpSeq = 0
  let anchorCache = {}
  let anchorTimeCache = {}
  let anchorFetching = false
  let anchorFetchToken = 0
  let anchorFailMap = {}
  let lastFetchTryAt = 0
  let lastEmptyFetchAt = 0
  let failedSid = ""
  let fetchRetryHandle = null
  let fetchRetrySeq = 0
  let fetchRetryCount = 0

  const renderNow = () => {
    if (disposed) return
    changed.Fire()
  }
  const fire = () => renderNow()
  let panelFlag = false
  let openToken = 0
  // pendingOpen bridges the gap between Open() and the host registering the popover.
  let pendingOpen = 0
  // Pure check safe to call during render.
  const popOpenNow = () => {
    try {
      if (Popover) {
        if (Popover.IsOpen(POP_ID)) return true
        return pendingOpen !== 0
      }
    } catch (e) {}
    return panelFlag
  }
  const resetPositioning = () => {
    posTarget = -1
    listTarget = -1
    posRetry = 0
  }
  // Handler-only: clear local open state if the host closed the popover on its own.
  const syncPopDown = () => {
    try {
      if (Popover && panelFlag && !pendingOpen && !Popover.IsOpen(POP_ID)) {
        panelFlag = false
        hoverOpen = false
        pinned = false
        focusOpen = false
        panelInside = false
        rowDrag = null
        showSettings = false
        clearCue = false
        resetPositioning()
        clearHoverState()
      }
    } catch (e) {}
  }
  const openPopover = () => {
    if (!Popover) {
      panelFlag = false
      pendingOpen = 0
      return
    }
    panelFlag = true
    const token = ++openToken
    pendingOpen = token
    try {
      Popover.Open({ id: POP_ID, anchorKey: "rail-strip", side: "left", align: "center", gap: 0 })
    } catch (e) {}
    try {
      task.delay(0.4, () => {
        if (pendingOpen !== token) return
        pendingOpen = 0
        if (disposed || !panelFlag) return
        let hostOpen = false
        try {
          hostOpen = !!Popover.IsOpen(POP_ID)
        } catch (e) {}
        if (hostOpen) return
        // Host never registered it; reconcile local state to closed.
        closePanel()
      })
    } catch (e) {
      if (pendingOpen === token) pendingOpen = 0
    }
  }
  const closePopover = () => {
    panelFlag = false
    pendingOpen = 0
    openToken++
    try {
      if (Popover) Popover.Close()
    } catch (e) {}
  }
  const isOpen = () => popOpenNow()
  const searchingNow = () => queryText.trim().length > 0

  const routedId = () => {
    try {
      const s = Sessions.Routed()
      return (s && s.id) || ""
    } catch (e) {
      return ""
    }
  }

  const readActive = () => {
    try {
      return Timeline.ActiveMessage() || ""
    } catch (e) {
      return ""
    }
  }

  const rowVersionCache = new WeakMap()
  const recomputeFiltered = () => {
    const q = queryText.trim().toLowerCase()
    let next
    if (!q) {
      next = turns
    } else {
      const terms = q.split(/\s+/).filter(Boolean)
      next = turns.filter((t) => {
        const hay = t.searchText !== undefined ? t.searchText : t.text.toLowerCase()
        return terms.every((x) => hay.includes(x))
      })
    }
    // Reuse the previous array only when id, text and position all match.
    const same =
      next.length === filtered.length &&
      next.every(
        (t, i) =>
          t.messageId === filtered[i].messageId &&
          t.text === filtered[i].text &&
          t.index === filtered[i].index &&
          t.timestamp === filtered[i].timestamp,
      )
    if (!same) {
      filtered = next
      filterGen++
    }
  }

  const clampWindow = () => {
    windowStart = clamp(windowStart, 0, Math.max(0, turns.length - WIN))
  }

  const clampListState = () => {
    cursor = clamp(cursor, 0, Math.max(0, filtered.length - 1))
    firstVisible = clamp(firstVisible, 0, Math.max(0, filtered.length - 1))
    if (!filtered.length) {
      listTarget = -1
      posTarget = -1
    } else if (listTarget >= 0) listTarget = clamp(listTarget, 0, filtered.length - 1)
    if (previewId && !turns.some((t) => t.messageId === previewId)) previewId = ""
  }

  // The reading anchor can be an assistant message; map it to the preceding user turn.
  const resolveActiveUserId = () => {
    anchorUserId = ""
    if (!activeId) return
    const idx = allTurns.findIndex((t) => t.messageId === activeId)
    if (idx >= 0) {
      for (let i = idx; i >= 0; i--) {
        if (allTurns[i].role === "user") {
          anchorUserId = allTurns[i].messageId
          return
        }
      }
    }
    if (turns.some((t) => t.messageId === activeId)) anchorUserId = activeId
  }

  // Refine a cached anchor mapping against newly fetched user turns by timestamp.
  const cachedAnchorUser = (id) => {
    let uid = anchorCache[id] || ""
    // A user anchor keeps its own id even outside the loaded window.
    if (uid === id) return uid
    const at = anchorTimeCache[id]
    if (at && turns.length) {
      const cur = turns.find((t) => t.messageId === uid)
      const curTs = cur ? cur.timestamp : 0
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].timestamp <= at) {
          if (turns[i].timestamp > curTs) {
            uid = turns[i].messageId
            anchorCache[id] = uid
          }
          break
        }
      }
    }
    return uid
  }

  // Fallback for anchors outside the loaded timeline: find user turn by message time.
  const resolveViaServer = (id) => {
    if (!id || !lastSid) return
    if (Object.prototype.hasOwnProperty.call(anchorCache, id)) {
      anchorUserId = cachedAnchorUser(id)
      applyJumpExpect()
      return
    }
    if (anchorFetching) return
    // 30s failure backoff per anchor id.
    if (anchorFailMap[id] && Date.now() - anchorFailMap[id] < 30000) return
    const sid = lastSid
    const token = ++anchorFetchToken
    anchorFetching = true
    Server.RequestAsync("GET", `/api/session/${sid}/message/${id}`)
      .then((resp) => {
        // Drop stale responses before touching anchorFetching.
        if (disposed || token !== anchorFetchToken || sid !== lastSid) return
        anchorFetching = false
        const body = resp && resp.ok ? resp.json : null
        const item = body ? body.data || body : null
        if (!item || !item.time || typeof item.time.created !== "number") {
          anchorFailMap[id] = Date.now()
          if (!anchorUserId && activeId && activeId !== id) resolveViaServer(activeId)
          return
        }
        delete anchorFailMap[id]
        let uid = ""
        if (item.type === "user") {
          uid = id
        } else {
          for (let i = turns.length - 1; i >= 0; i--) {
            if (turns[i].timestamp <= item.time.created) {
              uid = turns[i].messageId
              break
            }
          }
        }
        anchorCache[id] = uid
        anchorTimeCache[id] = item.time.created
        resolveActiveUserId()
        if (!anchorUserId && Object.prototype.hasOwnProperty.call(anchorCache, activeId)) {
          anchorUserId = cachedAnchorUser(activeId)
        }
        applyJumpExpect()
        if (activeId === id) {
          if (activeUserId) {
            pageOnActive(true)
            repositionOpenPanel()
          }
          fire()
        } else if (!anchorUserId) {
          resolveViaServer(activeId)
        }
      })
      .catch(() => {
        if (disposed || token !== anchorFetchToken || sid !== lastSid) return
        anchorFetching = false
        anchorFailMap[id] = Date.now()
        if (!anchorUserId && activeId && activeId !== id) resolveViaServer(activeId)
      })
  }

  const openTargetIdx = () => {
    if (!filtered.length) return -1
    if (searchingNow()) return 0
    return clamp(windowStart, 0, filtered.length - 1)
  }

  // scrollToIndex only reveals a row, not necessarily at the top: first reveal the
  // window's last row, then reveal posTarget at the top.
  const startPositioning = (desiredFirst) => {
    posRetry = 0
    posBaseFirst = firstVisible
    if (desiredFirst < 0 || !filtered.length) {
      listTarget = -1
      posTarget = -1
      return
    }
    const clamped = clamp(desiredFirst, 0, Math.max(0, filtered.length - WIN))
    posTarget = clamped
    listTarget =
      clamped <= 0 ? 0 : Math.min(clamped + WIN - 1, filtered.length - 1)
  }

  const repositionOpenPanel = () => {
    if (!isOpen()) return
    startPositioning(openTargetIdx())
  }

  // Cut off at the visible timeline's last prompt so staged reverts stay hidden.
  const visibleApiUsers = () => {
    if (!loadedUsers.length) return apiUsers
    const lastLoaded = loadedUsers[loadedUsers.length - 1]
    const lastId = lastLoaded.messageId
    const idx = apiUsers.findIndex((t) => t.messageId === lastId)
    if (idx >= 0) return apiUsers.slice(0, idx + 1)
    // Tail not fetched yet: never shrink to the narrow loaded window, and never leak items
    // newer than the visible tail. Keep API items within the visible tail's time instead.
    const lastTs = lastLoaded.timestamp || 0
    const lastApi = apiUsers.length ? apiUsers[apiUsers.length - 1] : null
    if (!lastTs || !lastApi || (lastApi.timestamp || 0) <= lastTs) return apiUsers
    const withinTail = apiUsers.filter((t) => (t.timestamp || 0) <= lastTs)
    // Visible window lies older than the retained slice: fall back to loaded users.
    return withinTail.length ? withinTail : loadedUsers
  }

  const refreshTurns = () => {
    if (!lastSid) {
      turns = []
      allTurns = []
      loadedUsers = []
      filtered = []
      filterGen++
      clampWindow()
      clampListState()
      return
    }
    let all = []
    try {
      all = Timeline.Turns(lastSid) || []
    } catch (e) {
      all = []
    }
    allTurns = all.map((t) => ({ messageId: t.messageId, role: t.role }))
    const out = []
    for (const t of all) {
      if (t.role !== "user") continue
      const text = t.text || ""
      out.push({
        messageId: t.messageId,
        text,
        searchText: text.toLowerCase(),
        timestamp: t.timestamp || 0,
        index: out.length,
        hv: hashText(text),
      })
    }
    loadedUsers = out
    // Prefer the full server list once loaded; otherwise use Timeline.Turns.
    turns = apiSid === lastSid ? visibleApiUsers() : out
    recomputeFiltered()
    resolveActiveUserId()
    clampWindow()
    clampListState()
  }

  // Fetch newest-first; cursor.next continues toward older messages.
  // Reverse back to oldest-first, dedupe by message id and keep newest MAX_FETCH_MESSAGES.
  const fetchAllUsers = () => {
    if (!lastSid) return
    if (fetching) {
      fetchDirty = true
      return
    }
    const sid = lastSid
    const token = ++fetchToken
    fetching = true
    fetchDirty = false
    lastFetchTryAt = Date.now()
    cancelFetchRetry()
    const pages = []
    const seenMessageIds = new Set()
    const seenNextCursors = new Set()
    const requestedCursors = new Set()
    let cursor = null
    let pageCount = 0
    const encode = (s) => {
      try {
        return Server.EncodeUri(s)
      } catch (e) {
        return encodeURIComponent(s)
      }
    }
    const step = () => {
      if (disposed || token !== fetchToken || sid !== lastSid) return
      const path = cursor
        ? `/api/session/${sid}/message?limit=100&type=user&cursor=${encode(cursor)}`
        : `/api/session/${sid}/message?limit=100&type=user&order=desc`
      if (cursor) requestedCursors.add(cursor)
      Server.RequestAsync("GET", path)
        .then((resp) => {
          // Ignore stale responses from superseded fetches or switched sessions.
          if (disposed || token !== fetchToken || sid !== lastSid) return
          if (!resp || !resp.ok || !resp.json || !Array.isArray(resp.json.data)) {
            finishFetchFailure(sid, token, `[rail] fetch users failed status=${resp ? resp.status : "none"}`)
            return
          }
          pageCount++
          for (const m of resp.json.data) {
            if (!m || !m.id || seenMessageIds.has(m.id)) continue
            seenMessageIds.add(m.id)
            pages.push(m)
          }
          const nxt = resp.json.cursor && resp.json.cursor.next
          if (
            nxt &&
            !seenNextCursors.has(nxt) &&
            !requestedCursors.has(nxt) &&
            pageCount < MAX_FETCH_PAGES &&
            pages.length < MAX_FETCH_MESSAGES &&
            resp.json.data.length > 0
          ) {
            seenNextCursors.add(nxt)
            cursor = nxt
            step()
            return
          }
          fetching = false
          failedSid = ""
          resetFetchRetry()
          if (nxt && pages.length >= MAX_FETCH_MESSAGES)
            console.log(`[rail] fetch users truncated at ${pages.length} messages (cap ${MAX_FETCH_MESSAGES})`)
          const ordered = pages.reverse()
          const kept = ordered.slice(Math.max(0, ordered.length - MAX_FETCH_MESSAGES))
          const firstForSid = apiSid !== sid
          apiUsers = kept.map((m, i) => {
            const text = m.text || ""
            return {
              messageId: m.id,
              text,
              searchText: text.toLowerCase(),
              timestamp: (m.time && m.time.created) || 0,
              index: i,
              hv: hashText(text),
            }
          })
          apiSid = sid
          turns = visibleApiUsers()
          recomputeFiltered()
          resolveActiveUserId()
          applyJumpExpect()
          clampWindow()
          clampListState()
          if (firstForSid) {
            primed = false
            pageOnActive()
            repositionOpenPanel()
            console.log(`[rail] users loaded=${apiUsers.length}`)
          }
          fire()
          if (fetchDirty) {
            fetchDirty = false
            maybeFetch()
          }
        })
        .catch(() => {
          finishFetchFailure(sid, token, "[rail] fetch users error")
        })
    }
    step()
  }

  // Append user messages newer than our current tail; full fetch on a gap.
  const fetchNewUsers = () => {
    if (!lastSid) return
    if (fetching) {
      fetchDirty = true
      return
    }
    const sid = lastSid
    const token = ++fetchToken
    fetching = true
    fetchDirty = false
    lastFetchTryAt = Date.now()
    cancelFetchRetry()
    Server.RequestAsync("GET", `/api/session/${sid}/message?limit=100&type=user&order=desc`)
      .then((resp) => {
        if (disposed || token !== fetchToken || sid !== lastSid) return
        if (!resp || !resp.ok || !resp.json || !Array.isArray(resp.json.data)) {
          finishFetchFailure(sid, token, `[rail] fetch new failed status=${resp ? resp.status : "none"}`)
          return
        }
        fetching = false
        failedSid = ""
        resetFetchRetry()
        const items = resp.json.data
        const apiLast = apiUsers.length ? apiUsers[apiUsers.length - 1].messageId : ""
        const anchorIdx = apiLast ? items.findIndex((m) => m && m.id === apiLast) : -1
        if (anchorIdx < 0) {
          fetchAllUsers()
          return
        }
        const known = new Set(apiUsers.map((t) => t.messageId))
        const fresh = []
        for (let i = anchorIdx - 1; i >= 0; i--) {
          const m = items[i]
          if (!m || !m.id || known.has(m.id)) continue
          known.add(m.id)
          fresh.push(m)
        }
        lastEmptyFetchAt = fresh.length ? 0 : Date.now()
        if (fresh.length) {
          const base = apiUsers.length
          apiUsers = apiUsers.concat(
            fresh.map((m, i) => {
              const text = m.text || ""
              return {
                messageId: m.id,
                text,
                searchText: text.toLowerCase(),
                timestamp: (m.time && m.time.created) || 0,
                index: base + i,
                hv: hashText(text),
              }
            }),
          )
          turns = visibleApiUsers()
          recomputeFiltered()
          resolveActiveUserId()
          applyJumpExpect()
          clampWindow()
          clampListState()
          fire()
        }
        if (fetchDirty) {
          fetchDirty = false
          maybeFetch()
        }
      })
      .catch(() => {
        finishFetchFailure(sid, token, "[rail] fetch new error")
      })
  }

  const maybeFetch = () => {
    if (!lastSid) return
    // 30s backoff applies to all fetch branches; manual retry clears failedSid first.
    if (failedSid === lastSid && Date.now() - lastFetchTryAt < FETCH_RETRY_BACKOFF_MS) return
    if (apiSid !== lastSid) {
      fetchAllUsers()
      return
    }
    if (!apiUsers.length) {
      if (loadedUsers.length) fetchAllUsers()
      return
    }
    const loadedLast = loadedUsers.length ? loadedUsers[loadedUsers.length - 1].messageId : ""
    if (!loadedLast) return
    if (apiUsers.some((t) => t.messageId === loadedLast)) {
      // Already fetched; mid-list positions are handled by visibleApiUsers.
      return
    }
    // Short cooldown after an empty incremental success.
    if (lastEmptyFetchAt && Date.now() - lastEmptyFetchAt < FETCH_EMPTY_COOLDOWN_MS) return
    fetchNewUsers()
  }

  const cancelFetchRetry = () => {
    fetchRetrySeq++
    const h = fetchRetryHandle
    fetchRetryHandle = null
    if (h != null) {
      try {
        task.cancel(h)
      } catch (e) {
        // Handle already cleared; a fired host timer checks fetchRetrySeq anyway.
      }
    }
  }

  const resetFetchRetry = () => {
    cancelFetchRetry()
    fetchRetryCount = 0
  }

  const scheduleFetchRetry = (sid) => {
    if (disposed || !sid || sid !== lastSid || fetchRetryHandle != null) return
    if (fetchRetryCount >= FETCH_RETRY_MAX) return
    fetchRetryCount++
    const seq = ++fetchRetrySeq
    // Fire slightly after the shared backoff deadline measured from request start.
    const waitMs = Math.max(100, FETCH_RETRY_BACKOFF_MS - (Date.now() - lastFetchTryAt) + 50)
    try {
      fetchRetryHandle = task.delay(waitMs / 1000, () => {
        fetchRetryHandle = null
        if (disposed || seq !== fetchRetrySeq || sid !== lastSid || failedSid !== sid) return
        maybeFetch()
        if (!fetching) fetchDirty = false
      })
    } catch (e) {
      fetchRetryHandle = null
      // Host timers unavailable: event-driven and manual retries still work.
    }
  }

  // Shared failure finish for full and incremental fetches: keeps dirty state, shows the
  // failure state immediately and arms one bounded backoff retry timer for this session.
  const finishFetchFailure = (sid, token, logMsg) => {
    if (disposed || token !== fetchToken || sid !== lastSid) return
    fetching = false
    failedSid = sid
    console.log(logMsg)
    scheduleFetchRetry(sid)
    fire()
  }

  const centerOn = (idx) => clamp(idx - PAGE, 0, Math.max(0, turns.length - WIN))

  const cancelHoverTimer = () => {
    if (hoverHandle != null) {
      try {
        task.cancel(hoverHandle)
      } catch (e) {}
      hoverHandle = null
    }
  }
  const cancelPageTimer = () => {
    if (pageHandle != null) {
      try {
        task.cancel(pageHandle)
      } catch (e) {}
      pageHandle = null
    }
  }
  const cancelPreviewTimer = () => {
    if (previewHandle != null) {
      try {
        task.cancel(previewHandle)
      } catch (e) {}
      previewHandle = null
    }
  }
  const cancelTipTimer = () => {
    if (tipHandle != null) {
      try {
        task.cancel(tipHandle)
      } catch (e) {}
      tipHandle = null
    }
  }
  const scheduleTipReady = (id) => {
    cancelTipTimer()
    try {
      tipHandle = task.delay(0.5, () => {
        tipHandle = null
        if (!disposed && hoverRowId === id) {
          tipReadyId = id
          fire()
        }
      })
    } catch (e) {
      tipHandle = null
    }
  }
  const cancelStableHover = () => {
    if (stableHoverHandle != null) {
      try {
        task.cancel(stableHoverHandle)
      } catch (e) {}
      stableHoverHandle = null
    }
  }
  const scheduleStableHover = (id) => {
    cancelStableHover()
    if (!id) {
      stableHoverId = ""
      return
    }
    try {
      stableHoverHandle = task.delay(0.18, () => {
        stableHoverHandle = null
        if (!disposed && previewId === id && stableHoverId !== id) {
          stableHoverId = id
          fire()
        }
      })
    } catch (e) {
      stableHoverHandle = null
    }
  }

  const syncPageTrackers = (idx) => {
    prevActiveIdx = idx
    prevTurnCount = turns.length
    primed = true
  }

  // Keep activeUserId inside the window. Snap on jump/init; on a real scroll onto
  // an edge tick, page after a brief rest.
  const pageOnActive = (snapOnly) => {
    const snap = snapOnly || !primed
    if (snap) {
      pageToken++
      cancelPageTimer()
    }
    resolveActiveUserId()
    if (!anchorUserId && activeId && Object.prototype.hasOwnProperty.call(anchorCache, activeId)) {
      anchorUserId = cachedAnchorUser(activeId)
    }
    applyJumpExpect()
    const idx = turns.findIndex((t) => t.messageId === activeUserId)
    if (idx < 0) {
      clampWindow()
      syncPageTrackers(-1)
      return
    }
    if (idx < windowStart || idx >= windowStart + WIN) {
      pageToken++
      cancelPageTimer()
      windowStart = centerOn(idx)
      syncPageTrackers(idx)
      return
    }
    if (idx !== windowStart && idx !== windowStart + WIN - 1) {
      syncPageTrackers(idx)
      return
    }
    const dest = centerOn(idx)
    if (dest === windowStart) {
      syncPageTrackers(idx)
      return
    }
    const countChanged = turns.length !== prevTurnCount
    if (snap || idx === prevActiveIdx || countChanged || dest !== idx - PAGE) {
      windowStart = dest
      syncPageTrackers(idx)
      return
    }
    syncPageTrackers(idx)
    const token = ++pageToken
    cancelPageTimer()
    try {
      pageHandle = task.delay(0.14, () => {
        pageHandle = null
        if (disposed || token !== pageToken) return
        const i2 = turns.findIndex((t) => t.messageId === activeUserId)
        if (i2 === windowStart || i2 === windowStart + WIN - 1) {
          windowStart = centerOn(i2)
          if (posTarget >= 0) startPositioning(openTargetIdx())
          fire()
        }
      })
    } catch (e) {
      pageHandle = null
      windowStart = dest
    }
  }

  // Clear hover state and timers directly since leave events can be lost on rebuild.
  const clearHoverState = () => {
    previewId = ""
    hoverRowId = ""
    tipReadyId = ""
    stableHoverId = ""
    cardHover = false
    stripPos = -1
    cancelPreviewTimer()
    cancelTipTimer()
    cancelStableHover()
  }

  const cancelJumpSettle = () => {
    if (jumpSettleHandle != null) {
      try {
        task.cancel(jumpSettleHandle)
      } catch (e) {}
      jumpSettleHandle = null
    }
  }

  const cancelJumpDeadline = () => {
    if (jumpDeadlineHandle != null) {
      try {
        task.cancel(jumpDeadlineHandle)
      } catch (e) {
        // Handle cleared below; fired timers still check jumpSeq and jumpExpectId.
      }
      jumpDeadlineHandle = null
    }
  }

  const clearJumpExpect = () => {
    jumpExpectId = ""
    jumpSettling = false
    jumpSettleNotBefore = 0
    cancelJumpSettle()
    cancelJumpDeadline()
  }

  // Keep an explicitly clicked message selected until the reading anchor settles.
  const applyJumpExpect = () => {
    activeUserId = anchorUserId
    if (!jumpExpectId) return
    if (!activeUserId || jumpSettling || activeUserId === jumpExpectId) {
      activeUserId = jumpExpectId
      return
    }
    const gi = turns.findIndex((t) => t.messageId === jumpExpectId)
    const ai = turns.findIndex((t) => t.messageId === anchorUserId)
    if (gi < 0 || ai < 0 || ai === gi - 1) {
      // Sticky headers can leave the preceding message at the top.
      activeUserId = jumpExpectId
      return
    }
    clearJumpExpect()
  }

  const armJumpSettle = () => {
    if (!jumpExpectId) return
    cancelJumpSettle()
    const seq = jumpSeq
    const wait = Math.max(0.22, (jumpSettleNotBefore - Date.now()) / 1000)
    try {
      jumpSettleHandle = task.delay(wait, () => {
        jumpSettleHandle = null
        if (disposed || seq !== jumpSeq || !jumpExpectId) return
        jumpSettling = false
        applyJumpExpect()
        pageOnActive(posTarget >= 0)
        fire()
      })
    } catch (e) {
      jumpSettleHandle = null
      jumpSettling = false
      applyJumpExpect()
    }
  }

  // Final deadline is armed once per jump and never pushed out by timeline events.
  const armJumpDeadline = () => {
    cancelJumpDeadline()
    if (!jumpExpectId) return
    const seq = jumpSeq
    const delaySec = Math.max(0, (jumpDeadlineAt - Date.now()) / 1000)
    try {
      jumpDeadlineHandle = task.delay(delaySec, () => {
        jumpDeadlineHandle = null
        if (disposed || seq !== jumpSeq || !jumpExpectId) return
        clearJumpExpect()
        pageOnActive(posTarget >= 0)
        if (!anchorUserId && activeId) resolveViaServer(activeId)
        fire()
      })
    } catch (e) {
      jumpDeadlineHandle = null
      clearJumpExpect()
      pageOnActive(posTarget >= 0)
      fire()
    }
  }

  const jumpTo = (turn) => {
    if (!turn || !lastSid) return
    const previousExpect = jumpExpectId
    const previousSettling = jumpSettling
    const previousNotBefore = jumpSettleNotBefore
    const previousDeadlineAt = jumpDeadlineAt
    jumpSeq++
    cancelJumpSettle()
    cancelJumpDeadline()
    jumpExpectId = turn.messageId
    jumpSettling = true
    jumpSettleNotBefore = Date.now() + 350
    jumpDeadlineAt = Date.now() + JUMP_TIMEOUT_MS
    activeUserId = turn.messageId

    let ok = false
    try {
      // Set selection before ScrollToMessage, which can fire timeline events synchronously.
      ok = Timeline.ScrollToMessage(lastSid, turn.messageId, { highlight: true })
    } catch (e) {
      ok = false
    }
    if (!ok) {
      jumpExpectId = previousExpect
      jumpSettling = previousSettling
      jumpSettleNotBefore = previousNotBefore
      jumpDeadlineAt = previousDeadlineAt
      applyJumpExpect()
      if (previousSettling) armJumpSettle()
      armJumpDeadline()
      return
    }
    try {
      editor.Blur()
    } catch (e) {}
    armJumpSettle()
    armJumpDeadline()
    pageToken++
    cancelPageTimer()
    posTarget = -1
    listTarget = -1
    clearHoverState()
    if (turn.index < windowStart || turn.index >= windowStart + WIN) {
      windowStart = centerOn(turn.index)
    }
    fire()
  }

  const schedulePreviewClear = (id) => {
    cancelPreviewTimer()
    try {
      previewHandle = task.delay(0.05, () => {
        previewHandle = null
        if (disposed) return
        if (hoverRowId === "" && stripPos < 0 && previewId === id) {
          previewId = ""
          fire()
        }
      })
    } catch (e) {
      previewHandle = null
    }
  }

  const clearSearch = () => {
    queryText = ""
    cursor = 0
    try {
      editor.SetText("")
    } catch (e) {}
  }

  const closeCheck = () => {
    hoverHandle = null
    syncPopDown()
    if (panelInside || pinned) return
    try {
      if (editor.Focused()) return
    } catch (e) {}
    focusOpen = false
    hoverOpen = false
    panelInside = false
    resetPositioning()
    clearHoverState()
    rowDrag = null
    showSettings = false
    clearCue = false
    if (!settings.retainOnClose) clearSearch()
    resetPositioning()
    try {
      editor.Blur()
    } catch (e) {}
    hoverSince = 0
    closePopover()
    fire()
  }
  const scheduleCloseCheck = () => {
    cancelHoverTimer()
    try {
      hoverHandle = task.delay(0.05, closeCheck)
    } catch (e) {
      closeCheck()
    }
  }
  const openPanelNow = () => {
    cancelHoverTimer()
    if (disposed || popOpenNow()) return
    if (!stripInside || hoverBlocked) return
    if (stripMoveSeen && stripPos < 0) return
    clampWindow()
    if (!anchorUserId) resolveViaServer(activeId)
    pageOnActive(true)
    openSeq++
    firstVisible = 0
    startPositioning(openTargetIdx())
    hoverOpen = true
    cancelTipTimer()
    tipReadyId = ""
    openPopover()
    fire()
  }
  const scheduleOpen = () => {
    cancelHoverTimer()
    try {
      hoverHandle = task.delay(0.22, () => {
        hoverHandle = null
        openPanelNow()
      })
    } catch (e) {}
  }

  const stripHover = (e) => {
    if (e.entered) {
      syncPopDown()
      // Only restart the dwell timer when coming from outside the strip.
      if (!stripInside) hoverSince = Date.now()
      stripInside = true
      stripPos = -1
      stripMoveSeen = false
      cancelHoverTimer()
      if (!pinned && !hoverOpen && !hoverBlocked) scheduleOpen()
    } else {
      // The opening popover also triggers a strip leave; give its frame a moment
      // to report enter before closing.
      stripInside = false
      stripPos = -1
      stripDown = null
      hoverBlocked = false
      if (previewId) schedulePreviewClear(previewId)
      scheduleCloseCheck()
    }
  }

  const railHover = (e) => {
    if (e.entered) {
      panelInside = true
      cancelHoverTimer()
      if (isOpen()) {
        if (focusOpen && !pinned) hoverOpen = true
      }
      return
    }
    panelInside = false
    hoverOpen = false
    hoverBlocked = false
    stripDown = null
    rowDrag = null
    const dirty = !!(previewId || tipReadyId || stableHoverId || hoverRowId)
    clearHoverState()
    scheduleCloseCheck()
    if (dirty) fire()
  }
  const headerHover = (e) => {
    if (e.entered) {
      const dirty = !!(previewId || tipReadyId || stableHoverId)
      clearHoverState()
      if (dirty) fire()
    }
  }

  const closePanel = () => {
    cancelHoverTimer()
    pinned = false
    hoverOpen = false
    focusOpen = false
    stripDown = null
    stripInside = false
    panelInside = false
    wheelAcc = 0
    resetPositioning()
    rowDrag = null
    hoverBlocked = false
    showSettings = false
    clearCue = false
    clearHoverState()
    if (!settings.retainOnClose) clearSearch()
    resetPositioning()
    try {
      editor.Blur()
    } catch (e) {}
    hoverSince = 0
    closePopover()
    fire()
  }

  // First Esc clears search, second closes. refocus puts focus back in the field.
  const handleEscape = (refocus) => {
    if (queryText) {
      clearCue = false
      clearCueSuppressUntil = Date.now() + 300
      try {
        editor.SetText("")
      } catch (e) {}
      if (refocus) {
        try {
          task.defer(() => {
            if (!disposed) editor.Focus()
          })
        } catch (e) {}
      }
    } else {
      closePanel()
    }
  }
  const panelKey = (e) => {
    if (!e || e.keyName !== "Escape") return
    handleEscape(true)
  }

  const wheelList = (e) => {
    syncPopDown()
    const dy = (e && e.dy) || 0
    if (!dy || !filtered.length) return
    wheelAcc += dy
    const steps = Math.trunc(wheelAcc / ROW_H)
    if (!steps) return
    wheelAcc -= steps * ROW_H
    if (!isOpen()) {
      cancelHoverTimer()
      hoverOpen = true
      openSeq++
      firstVisible = 0
      clearHoverState()
      if (!anchorUserId) resolveViaServer(activeId)
      pageOnActive(true)
      const openBase = openTargetIdx()
      startPositioning(
        clamp((openBase >= 0 ? openBase : windowStart) + steps, 0, Math.max(0, filtered.length - WIN)),
      )
      openPopover()
      fire()
      return
    }
    const wasPosing = posTarget >= 0
    posTarget = -1
    const base = !wasPosing && listTarget >= 0 ? listTarget : firstVisible
    listTarget = clamp(base + steps, 0, filtered.length - 1)
    fire()
  }

  Timeline.Changed.Connect(() => {
    const genBefore = filterGen
    refreshTurns()
    activeId = readActive()
    resolveActiveUserId()
    applyJumpExpect()
    if (!anchorUserId) resolveViaServer(activeId)
    if (jumpSettling && jumpExpectId) armJumpSettle()
    clampListState()
    maybeFetch()
    if (
      posTarget >= 0 &&
      (filterGen !== genBefore || posTarget > Math.max(0, filtered.length - WIN))
    ) {
      startPositioning(clamp(posTarget, 0, Math.max(0, filtered.length - WIN)))
    }
    fire()
  })
  Timeline.ActiveMessageChanged.Connect((id) => {
    activeId = id || ""
    resolveActiveUserId()
    if (!anchorUserId) resolveViaServer(activeId)
    applyJumpExpect()
    if (jumpSettling && jumpExpectId) {
      armJumpSettle()
      syncPageTrackers(turns.findIndex((t) => t.messageId === activeUserId))
      fire()
      return
    }
    pageOnActive(posTarget >= 0)
    if (posTarget >= 0) startPositioning(openTargetIdx())
    fire()
  })
  Sessions.RoutedChanged.Connect((session) => {
    lastSid = (session && session.id) || routedId()
    cancelHoverTimer()
    cancelPageTimer()
    pageToken++
    fetchToken++
    fetching = false
    fetchDirty = false
    resetFetchRetry()
    apiUsers = []
    apiSid = ""
    failedSid = ""
    lastEmptyFetchAt = 0
    anchorCache = {}
    anchorTimeCache = {}
    anchorFetching = false
    anchorFetchToken++
    anchorFailMap = {}
    pinned = false
    hoverOpen = false
    focusOpen = false
    stripInside = false
    panelInside = false
    hoverSince = 0
    hoverBlocked = false
    stripMoveSeen = false
    stripDown = null
    rowDrag = null
    showSettings = false
    clearCue = false
    clearCueSuppressUntil = 0
    lastListMode = ""
    clearHoverState()
    wheelAcc = 0
    cursor = 0
    firstVisible = 0
    listTarget = -1
    posTarget = -1
    jumpSeq++
    clearJumpExpect()
    jumpDeadlineAt = 0
    anchorUserId = ""
    activeUserId = ""
    windowStart = 0
    primed = false
    prevActiveIdx = -1
    prevTurnCount = 0
    queryText = ""
    try {
      editor.Blur()
    } catch (e) {}
    closePopover()
    try {
      editor.SetText("")
    } catch (e) {}
    refreshTurns()
    activeId = readActive()
    pageOnActive()
    if (!anchorUserId) resolveViaServer(activeId)
    maybeFetch()
    fire()
  })
  editor.Changed.Connect((text) => {
    clearHoverState()
    queryText = typeof text === "string" ? text : editor.Text()
    cursor = 0
    recomputeFiltered()
    clampListState()
    const modeNow = searchingNow() ? "search" : "all"
    const modeFlipped = modeNow !== lastListMode
    lastListMode = modeNow
    // Popover.Close() is queued; also check local open state before arming positioning.
    if (!filtered.length || !isOpen() || (!panelFlag && pendingOpen === 0)) {
      resetPositioning()
    } else if (searchingNow()) {
      if (modeFlipped) firstVisible = 0
      startPositioning(0)
    } else {
      if (modeFlipped) firstVisible = 0
      startPositioning(clamp(windowStart, 0, Math.max(0, filtered.length - WIN)))
    }
    // Render immediately so typed characters paint without waiting for another event.
    renderNow()
  })
  editor.KeyPressed.Connect((key) => {
    if (key === "Escape") {
      handleEscape(false)
    } else if (key === "ArrowDown") {
      if (!searchingNow() || !filtered.length) return
      cursor = clamp(cursor + 1, 0, filtered.length - 1)
      posTarget = -1
      listTarget = cursor
      renderNow()
    } else if (key === "ArrowUp") {
      if (!searchingNow() || !filtered.length) return
      cursor = clamp(cursor - 1, 0, filtered.length - 1)
      posTarget = -1
      listTarget = cursor
      renderNow()
    }
  })
  editor.FocusChanged.Connect((focused) => {
    if (focused) {
      focusOpen = true
      // Show the clear icon on focus unless just cleared with Esc.
      if (Date.now() >= clearCueSuppressUntil) clearCue = true
      renderNow()
      return
    }
    focusOpen = false
    clearCue = false
    // Always repaint on blur so the clear icon can't stay stuck on screen.
    renderNow()
    syncPopDown()
    if (!panelFlag && !settings.retainOnClose) clearSearch()
    if (!pinned && !panelInside && !stripInside) scheduleCloseCheck()
  })
  let toggleCommand = null
  I18n.Changed.Connect((locale) => {
    localeId = (locale && locale.id) || localeId
    localeGen++
    if (!disposed && toggleCommand) {
      // Command titles are snapshotted at registration; re-register with the same id
      // so the palette title follows the new language without touching keybinds.
      try {
        toggleCommand.Withdraw()
      } catch (e) {
        console.log("[rail] command withdraw failed")
      }
      try {
        toggleCommand = registerToggleCommand()
      } catch (e) {
        console.log("[rail] command title refresh failed")
      }
    }
    fire()
  })
  ctx.Disposing.Connect(() => {
    disposed = true
    toggleCommand = null
    cancelHoverTimer()
    cancelPageTimer()
    cancelPreviewTimer()
    cancelTipTimer()
    cancelStableHover()
    cancelJumpSettle()
    cancelJumpDeadline()
    resetFetchRetry()
  })

  lastSid = routedId()
  queryText = editor.Text()
  refreshTurns()
  activeId = readActive()
  pageOnActive()
  if (!anchorUserId) resolveViaServer(activeId)
  maybeFetch()
  console.log(`[rail] BUILD ${BUILD}`)

  const runToggleCommand = () => {
    syncPopDown()
    if (isOpen()) {
      closePanel()
    } else {
      pinned = true
      openSeq++
      firstVisible = 0
      clearHoverState()
      clampWindow()
      if (!anchorUserId) resolveViaServer(activeId)
      pageOnActive(true)
      startPositioning(openTargetIdx())
      openPopover()
      fire()
      try {
        task.delay(0.08, () => {
          if (!disposed && isOpen()) editor.Focus()
        })
      } catch (e) {}
    }
  }
  function registerToggleCommand() {
    return ctx.AddCommand({
      id: "toggle",
      title: I18n.T("command.toggle"),
      // No default keybind: mod+alt+r belongs to OpenCode's Review shortcut.
      editable: true,
      run: runToggleCommand,
    })
  }
  toggleCommand = registerToggleCommand()

  const tickNode = (turn) => {
    if (turn.messageId === activeUserId)
      return ui.box({ key: turn.messageId, w: 20, h: 2, radius: 1, fill: "accent" })
    if (turn.messageId === previewId)
      return ui.box({ key: turn.messageId, w: 16, h: 2, radius: 1, fill: "accent", opacity: 0.5 })
    return ui.box({ key: turn.messageId, w: 9, h: 2, radius: 1, fill: "text-weaker", opacity: 0.7 })
  }

  const buildRail = (view) => {
    if (!lastSid) {
      return ui.row({ pin: { right: 14, top: 0, bottom: 0 }, justify: "end", align: "center" }, [
        ui.box({ h: 0 }),
      ])
    }
    const viewTurns = turns.slice(windowStart, windowStart + WIN)
    // Height tracks total user turns, not filtered count, so search doesn't resize it.
    const listH = (turns.length ? Math.min(WIN, turns.length) : WIN) * ROW_H
    const restPanelH = HEAD_H + listH + PAD
    const openNow = isOpen()
    const stripH = turns.length || openNow ? restPanelH : 0

    const cellAtY = (y) => {
      if (y < 0 || y >= viewTurns.length * ROW_H) return -1
      return Math.floor(y / ROW_H)
    }

    // Memo version includes session, message ids and height so stale ticks never survive.
    const stripVersion = `${lastSid}|${stripH}|${windowStart}|${previewId}|${activeUserId}|${turns.length}|${listH}|${localeGen}|${viewTurns
      .map((t) => t.messageId)
      .join(",")}`
    // Keep the popover anchor in a separate sibling box so rebuilding ticks
    // never replaces the node the popover is anchored to.
    const stripAnchor = ui.box({ key: "rail-strip", pin: { left: 39, top: 0 }, w: 1, h: stripH })
    const stripVisual = view.Memo("rail-strip-visual", stripVersion, () =>
      ui.box({ key: "rail-strip-visual-box", pin: { left: 0, top: 0 }, w: 39, h: stripH, onHover: view.Handler(stripHover) }, [
      ui.col(
        { key: "rail-strip-col", w: 39, h: stripH, pt: HEAD_H, gap: 0, align: "end" },
        viewTurns.map((t) => ui.row(CELL, { key: t.messageId }, [tickNode(t)])),
      ),
      ui.surface({
        key: "rail-strip-surface",
        pin: { top: HEAD_H, bottom: PAD, left: 0, right: 0 },
        cursor: "pointer",
        fit: "fill",
        placeholder: ui.hex("#00000000"),
        onPointerDown: view.Handler((e) => {
          if (e.button && e.button !== "left") {
            stripDown = null
            return
          }
          const pos = cellAtY(e.y)
          stripDown = pos >= 0 && viewTurns[pos] ? { x: e.x, y: e.y, turn: viewTurns[pos], moved: false } : null
          if (stripDown) hoverBlocked = true
        }),
        onPointerMove: view.Handler((e) => {
          syncPopDown()
          if (!e.buttons) hoverBlocked = false
          stripInside = true
          // Restore dwell start time if a rebuild cleared it while pointer is still here.
          if (!hoverSince) hoverSince = Date.now()
          stripMoveSeen = true
          cancelPreviewTimer()
          const pos = cellAtY(e.y)
          stripPos = pos
          hoverRowId = ""
          // Also try opening from pointer-move once dwell has passed, not just from timers.
          if (!pinned && !hoverBlocked && pos >= 0 && hoverSince && Date.now() - hoverSince >= 220)
            openPanelNow()
          if (!pinned && !hoverOpen && !hoverBlocked && hoverHandle == null && pos >= 0 && hoverSince) scheduleOpen()
          if (stripDown && Math.hypot(e.x - stripDown.x, e.y - stripDown.y) > 4) {
            stripDown.moved = true
          }
          let target = ""
          if (pos >= 0) {
            // Query isOpen() live rather than trusting a Memo-captured value.
            target = isOpen()
              ? filtered[firstVisible + pos]?.messageId || ""
              : turns[windowStart + pos]?.messageId || ""
          }
          if (target !== previewId) {
            previewId = target
            scheduleStableHover(target)
            fire()
          }
        }),
        onPointerUp: view.Handler((e) => {
          if (stripDown && e && Math.hypot(e.x - stripDown.x, e.y - stripDown.y) > 4) {
            stripDown.moved = true
          }
          if (stripDown && !stripDown.moved && stripDown.turn) jumpTo(stripDown.turn)
          stripDown = null
          hoverBlocked = false
          if (previewId) {
            previewId = ""
            fire()
          }
        }),
        onScroll: view.Handler(wheelList),
      }),
      ]))

    // Wrap anchor and visual in one box so pin offsets align to the centered strip.
    const stripWrap = ui.box({ key: "rail-strip-wrap-box", w: 39, h: stripH }, [stripAnchor, stripVisual])

    return ui.row(
      {
        key: "rail-root",
        pin: { right: 14, top: 0, bottom: 0 },
        justify: "end",
        align: "center",
        opacity: openNow ? 1 : 0.62,
      },
      [stripWrap],
    )
  }

  const buildPopover = (view) => {
    const idxW = Math.max(12, String(turns.length).length * 6)
    const panelW = 323 + idxW
    const searching = searchingNow()
    const listH = (turns.length ? Math.min(WIN, turns.length) : WIN) * ROW_H
    // Hovered row (when enabled), else active row, else first visible row.
    const dateRowId = (settings.hoverDate ? stableHoverId : "") || activeUserId
    const dateRow = dateRowId ? turns.find((t) => t.messageId === dateRowId) : null
    const dateText = fmtDate(
      (dateRow && dateRow.timestamp) ||
        filtered[clamp(firstVisible, 0, Math.max(0, filtered.length - 1))]?.timestamp ||
        0,
      localeId,
      I18n,
    )
    // editor.Version() tracks text/selection/focus; clearCue is in the key so the icon
    // still updates when FocusChanged fires after an early render.
    const fieldZone = view.Memo("rail-search", `${localeGen}:${editor.Version()}:${clearCue ? 1 : 0}`, () => {
      const items = [
        ui.icon("magnifying-glass", { size: 14, color: "icon-weak" }),
        ui.field({
          key: "rail-search-field",
          editor,
          variant: "bare",
          dir: "auto",
          label: I18n.T("search"),
          placeholder: I18n.T("search"),
          grow: 1,
          shrink: true,
          minW: 0,
          keys: ["ArrowUp", "ArrowDown", "Escape"],
          onSubmit: view.Handler(() => {
            if (!searchingNow() || !filtered.length) return
            const t = filtered[clamp(cursor, 0, filtered.length - 1)]
            if (t) jumpTo(t)
          }),
        }),
      ]
      if (searchingNow() || clearCue) {
        items.push(
          // A non-button role keeps pointer-down from moving keyboard focus here;
          // otherwise removing the focused button returns focus to the field.
          ui.row({
            key: "rail-clear",
            role: "group",
            label: I18n.T("clear"),
            help: I18n.T("clear"),
            w: 24,
            h: 24,
            align: "center",
            justify: "center",
            radius: 6,
            cursor: "pointer",
            hover: "surface-hover",
            press: "surface-press",
            onPress: view.Handler(() => {
              clearCue = false
              try {
                editor.SetText("")
              } catch (e) {}
              try {
                editor.Blur()
              } catch (e) {}
            }),
          }, [ui.icon("close", { size: 16, color: "icon-base" })]),
        )
      }
      return ui.row(
        {
          key: "rail-search",
          grow: 1,
          shrink: true,
          minW: 0,
          h: 31,
          pl: 8,
          pr: 8,
          gap: 6,
          radius: 8,
          fill: "surface-2",
          border: "border-weak",
          borderWidth: 1,
          cursor: "text",
          align: "center",
          onPress: view.Handler(() => {
            // Defer focus past press dispatch so the host's press routing doesn't undo it.
            if (editor.Focused()) return
            try {
              task.delay(0.05, () => {
                if (!disposed && isOpen()) editor.Focus()
              })
            } catch (e) {
              try {
                editor.Focus()
              } catch (err) {}
            }
          }),
        },
        items,
      )
    })
    const header = ui.row(
      { key: "rail-header", w: panelW, h: HEAD_H, pl: 8, pr: 10, gap: 8, align: "center", onHover: view.Handler(headerHover) },
      [
        fieldZone,
        ui.row({ key: "rail-date", w: 68, justify: "end" }, [
          ui.text(dateText, { size: 10.5, color: "text-muted", tabular: true }),
        ]),
        ui.iconButton({
          key: "rail-settings-btn",
          icon: "outline-dots",
          label: I18n.T("settings"),
          help: I18n.T("settings"),
          size: "small",
          cursor: "pointer",
          onPress: view.Handler(() => {
            showSettings = !showSettings
            if (!showSettings) {
              // Settings view unmounts the virtualList; restore the current reading window on return.
              pageOnActive(true)
              firstVisible = 0
              startPositioning(openTargetIdx())
            }
            fire()
          }),
        }),
      ],
    )

    const cursorId = searching ? filtered[cursor]?.messageId || "" : ""
    const rowStyleKey = `${localeGen}:${settings.deepText ? 1 : 0}:${panelW}`
    const listNodeProps = {
      key: `rail-list-${openSeq}-${searching ? "search" : "all"}`,
      w: panelW,
      count: filtered.length,
      estimatedRowHeight: ROW_H,
      version: `${openSeq}|${filterGen}|${localeGen}`,
      rowKey: (i) => (filtered[i] ? filtered[i].messageId : String(i)),
      h: listH,
      scrollToIndex: listTarget >= 0 ? listTarget : undefined,
      onVisibleRows: view.Handler((e) => {
        let dirty = false
        // Visible range is half-open: [first, last).
        const first = typeof e.first === "number" ? e.first : null
        const last = first === null ? null : typeof e.last === "number" ? e.last : first + WIN
        if (first !== null) {
          if (posTarget >= 0) {
            const expectedLast = clamp(listTarget, 0, Math.max(0, filtered.length - WIN))
            const expectedTop = Math.max(0, listTarget - WIN + 1)
            const userStepped =
              first !== posBaseFirst &&
              Math.abs(first - posBaseFirst) <= 2 &&
              first !== posTarget &&
              first !== expectedLast &&
              first !== expectedTop
            if (userStepped) {
              // Small user scroll away from expected targets: stop auto-positioning.
              posTarget = -1
              listTarget = -1
              posRetry = 0
              dirty = true
            } else if (first === posTarget) {
              posTarget = -1
              listTarget = -1
              posRetry = 0
              dirty = true
            } else if (listTarget === posTarget) {
              // Didn't land on posTarget yet: retry up to 3 times.
              if (++posRetry >= 3) {
                posTarget = -1
                listTarget = -1
                posRetry = 0
                dirty = true
              } else {
                // Re-setting the same scrollToIndex is ignored, so clear it for one frame first.
                listTarget = -1
                dirty = true
                const target = posTarget
                try {
                  task.delay(0.03, () => {
                    if (!disposed && posTarget === target) {
                      listTarget = target
                      fire()
                    }
                  })
                } catch (err) {}
              }
            } else if (listTarget > posTarget && last !== null && first <= listTarget && listTarget < last) {
              listTarget = posTarget
              dirty = true
            }
          } else if (listTarget >= 0) {
            const inRange = first <= listTarget && (last === null || listTarget < last)
            const manualStep = first !== firstVisible && Math.abs(first - firstVisible) <= 2
            if (inRange || manualStep) {
              listTarget = -1
              dirty = true
            }
          }
        }
        if (typeof e.first === "number" && e.first !== firstVisible) {
          firstVisible = e.first
          dirty = true
          // Hide an already-visible tip on scroll; pending dwell timers are left alone.
          if (tipReadyId) {
            tipReadyId = ""
            cancelTipTimer()
            dirty = true
          }
          if (stripPos >= 0) {
            const t = filtered[firstVisible + stripPos]
            if (t && t.messageId !== previewId) {
              previewId = t.messageId
              scheduleStableHover(t.messageId)
              dirty = true
            }
          }
        }
        if (dirty) fire()
      }),
      renderRow: (i) => {
        const t = filtered[i]
        if (!t) return ui.box({ h: ROW_H })
        const isActive = t.messageId === activeUserId
        const isPreview = t.messageId === previewId
        const isCursor = !!cursorId && t.messageId === cursorId
        const rowNode = ui.row(
          ROW,
          {
            key: t.messageId,
            cursor: "pointer",
            fill: isActive ? "accent-subtle" : isPreview ? "surface-hover" : undefined,
            outline: isCursor ? "accent" : undefined,
            role: "button",
            label: oneLine(t.text) || I18n.T("noText"),
            onPress: view.Handler(() => {
              const rd = rowDrag
              rowDrag = null
              // Ignore only the click fired right after a drag.
              if (rd && rd.id === t.messageId && rd.moved && Date.now() - rd.at < 400) return
              jumpTo(t)
            }),
            onDrag: view.Handler((e) => {
              if (e.phase === "down") {
                rowDrag = { id: t.messageId, moved: false, dist: 0, at: Date.now() }
              } else if (e.phase === "move" && rowDrag && rowDrag.id === t.messageId) {
                const d = Math.hypot(e.dx || 0, e.dy || 0)
                rowDrag.dist += d
                if (d > 4 || rowDrag.dist > 4) rowDrag.moved = true
              } else if (e.phase === "up" && rowDrag && rowDrag.id === t.messageId) {
                if (e.cancelled || !rowDrag.moved) rowDrag = null
                else rowDrag.at = Date.now()
              }
            }),
            onHover: view.Handler((e) => {
              if (e.entered) {
                cancelHoverTimer()
                hoverRowId = t.messageId
                stripPos = -1
                cancelPreviewTimer()
                if (tipReadyId && tipReadyId !== t.messageId) tipReadyId = ""
                scheduleTipReady(t.messageId)
                scheduleStableHover(t.messageId)
                if (previewId !== t.messageId) {
                  previewId = t.messageId
                  fire()
                }
              } else {
                // Ignore leaves once another row is hovered, and keep stableHoverId
                // through row transitions so the date doesn't fall back mid-debounce.
                if (hoverRowId === t.messageId) {
                  hoverRowId = ""
                  cancelTipTimer()
                }
                if (tipReadyId === t.messageId && !cardHover) {
                  tipReadyId = ""
                  fire()
                }
                if (previewId === t.messageId) schedulePreviewClear(t.messageId)
              }
            }),
          },
          [
            ui.row({ w: idxW, justify: "end" }, [
              ui.text(String(t.index + 1), {
                size: 10,
                mono: true,
                weight: 600,
                tabular: true,
                color: isActive ? "accent" : "text-muted",
              }),
            ]),
            ui.text(oneLine(t.text) || I18n.T("noText"), ROW_TEXT, {
              w: panelW - idxW - 47,
              maxW: panelW - idxW - 47,
              dir: "auto",
              color: isActive ? "text-strong" : settings.deepText ? "text-chrome" : "text-base",
              weight: isActive ? 500 : undefined,
            }),
            ui.row({ w: 19, justify: "end", align: "center" }, [
              isActive
                ? ui.box({ w: 20, h: 2, radius: 1, fill: "accent" })
                : isPreview
                  ? ui.box({ w: 16, h: 2, radius: 1, fill: "accent", opacity: 0.5 })
                  : ui.box({ w: 9, h: 2, radius: 1, fill: "text-weaker", opacity: 0.7 }),
            ]),
          ],
        )
        return rowNode
      },
    }

    const listZone = view.Memo(
      "rail-list-zone",
      `${openSeq}|${filterGen}|${localeGen}|${listH}|${settings.deepText ? 1 : 0}|${listTarget}|${posTarget}|${posRetry}|${posBaseFirst}|${previewId}|${activeUserId}|${cursorId}|${tipReadyId}|${panelW}|${searching ? 1 : 0}`,
      () => {
        const rowVersions = filtered.map((t) => {
          const flagIdx =
            ((t.messageId === activeUserId ? 1 : 0) << 3) |
            ((t.messageId === previewId ? 1 : 0) << 2) |
            ((cursorId && t.messageId === cursorId ? 1 : 0) << 1) |
            (tipReadyId === t.messageId ? 1 : 0)
          let entry = rowVersionCache.get(t)
          if (!entry || entry.styleKey !== rowStyleKey) {
            entry = {
              styleKey: rowStyleKey,
              base: `${t.messageId}:${t.hv}:${t.timestamp}:${t.index}:${rowStyleKey}:`,
              values: new Array(16).fill(null),
            }
            rowVersionCache.set(t, entry)
          }
          let v = entry.values[flagIdx]
          if (v === null) {
            v = entry.base + ROW_FLAG_SUFFIX[flagIdx]
            entry.values[flagIdx] = v
          }
          return v
        })
        return ui.col({ key: "rail-list-col", w: panelW }, [ui.virtualList({ ...listNodeProps, rowVersions })])
      },
    )
    const settingRow = (name, label) =>
      ui.row({ key: `set-row-${name}`, h: 34, align: "center", gap: 8, px: 4 }, [
        ui.text(label, { key: `set-lbl-${name}`, grow: 1, shrink: true, minW: 0, size: 12, color: "text-base" }),
        ui.switch({
          key: `set-sw-${name}`,
          checked: !!settings[name],
          label,
          onChange: view.Handler((e) => {
            settings[name] =
              e && typeof e.checked === "boolean" ? e.checked : !settings[name]
            saveSettings()
            fire()
          }),
        }),
      ])
    // Same height as the list so switching views doesn't resize the panel; scrolls on short lists.
    const settingsArea = ui.col(
      { key: "rail-settings", w: panelW, h: listH, px: 8, pt: 8, pb: 2, gap: 2, scrollY: true },
      [
        settingRow("hoverDate", I18n.T("setHoverDate")),
        settingRow("retainOnClose", I18n.T("setRetainOnClose")),
        settingRow("hoverFullText", I18n.T("setHoverFullText")),
        settingRow("deepText", I18n.T("setDeepText")),
      ],
    )

    const listArea = showSettings
      ? settingsArea
      : filtered.length
      ? listZone
      : failedSid === lastSid && lastSid && !searching
        ? ui.row(
            {
              key: "rail-empty",
              w: panelW,
              h: listH,
              justify: "center",
              pt: 26,
              cursor: "pointer",
              onPress: view.Handler(() => {
                failedSid = ""
                lastFetchTryAt = 0
                lastEmptyFetchAt = 0
                resetFetchRetry()
                maybeFetch()
                fire()
              }),
            },
            [ui.text(I18n.T("loadFailed"), { size: 12, color: "text-weaker" })],
          )
        : ui.row({ key: "rail-empty", w: panelW, h: listH, justify: "center", pt: 26 }, [
            ui.text(I18n.T(searching ? "empty" : fetching ? "loading" : "noTurns"), {
              size: 12,
              color: "text-weaker",
            }),
          ])

    const tipRow = tipReadyId ? turns.find((t) => t.messageId === tipReadyId) : null
    const settingsFooter = showSettings
      ? ui.row(
          { key: "rail-settings-footer", w: panelW, h: PAD, pb: 2, shrink: false, align: "start", justify: "center" },
          [ui.text("© Neekolor", { key: "rail-settings-copy", size: 11, lineHeight: 12, color: "text-weaker" })],
        )
      : null
    // In settings view the footer row itself occupies the PAD bottom band (pb is 0 so total height matches).
    const panelCol = ui.col({ key: "rail-panel-col", w: panelW, pb: showSettings ? 0 : PAD }, [
      header,
      listArea,
      ...(settingsFooter ? [settingsFooter] : []),
      // Fixed tooltip at the panel's bottom-left corner; driven via open rather than
      // hover state so row rebuilds don't drop it while the pointer is on the card.
      ui.tooltip(
        {
          key: "rail-tip-anchor",
          side: "bottom",
          align: "end",
          gap: 6,
          open: settings.hoverFullText && !!tipReadyId,
          disabled: !settings.hoverFullText || !tipReadyId,
        },
        [
          ui.box({ key: "rail-tip-trigger", pin: { left: 0, bottom: 0 }, w: 1, h: 1, opacity: 0 }),
          ui.col(
            {
              key: "rail-tip-card",
              w: 320,
              maxH: 260,
              scrollY: true,
              onHover: view.Handler((e) => {
                cardHover = !!e.entered
              }),
            },
            [
              ui.text((tipRow && tipRow.text) || I18n.T("noText"), {
                size: 12,
                lineHeight: 17,
                wrap: true,
                maxW: 320,
                dir: "auto",
                color: settings.deepText ? "text-chrome" : "text-base",
              }),
            ],
          ),
        ],
      ),
    ])
    const panel = ui.box({ key: "rail-panel-box", w: panelW }, [panelCol])

    return ui.frame(
      {
        key: "rail-panel",
        fill: "surface-1",
        radius: 14,
        border: "border-base",
        borderWidth: 1,
        shadow: "floating",
        clip: 14,
        enter: view.reducedMotion ? "none" : "fade",
        keys: ["Escape"],
        onKey: view.Handler(panelKey),
        onHover: view.Handler(railHover),
      },
      [panel],
    )
  }

  ctx.AddPopover({
    id: POP_ID,
    width: 360,
    // Build fresh per render; no outer Memo around the popover root.
    render: (view, props) => buildPopover(view),
  })

  ctx.AddSlot({
    id: "rail",
    at: "window.overlay",
    render: (view, props) => {
      const version = `${changed.Version()}|${props.sessionId || ""}|${props.width || 0}|${props.height || 0}`
      return view.Memo("rail", version, () => buildRail(view))
    },
  })
})
