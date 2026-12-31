'use strict'

const crypto = require('crypto')
const batchSize = 80
const hash = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const validId = id => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(id)
const int = n => Number.isSafeInteger(n) && n >= 0 && n < 10000000
const dict = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const invalid = { ok: false, code: 'INVALID' }
const forbidden = { ok: false, code: 'FORBIDDEN' }
const unavailable = { ok: false, code: 'UNAVAILABLE' }
const publicId = 'yijian'
const validRevision = x => typeof x === 'string' && /^[0-9a-f]{8}$/.test(x)

// 只接受服务端设置的单个账号。两个变量同时设置时必须指向同一人。
function isLibraryOwner(appId, owner) {
  const profile = process.env.JOURNEY_OWNER_PROFILE
  const openId = process.env.JOURNEY_OWNER_OPENID
  if (!appId || (!profile && !openId)) return false
  if (profile && (!/^[0-9a-f]{32}$/.test(profile) || owner !== profile)) return false
  if (openId && (!/^[a-zA-Z0-9_-]{1,128}$/.test(openId) || owner !== hash(appId, openId))) return false
  return true
}

// 与内容生成器的版本编码保持一致，仅检查发布一致性。权限由上面的账号判断提供。
function revision(data) {
  const s = JSON.stringify(data)
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return ('00000000' + (h >>> 0).toString(16)).slice(-8)
}

async function privateContent(readPrivate, op, id, rev, format) {
  const prefix = format === 2 ? 'v2/' : '';
  if (!readPrivate) return unavailable
  if (op === 'book' && (!validId(id) || !validRevision(rev))) return invalid
  try {
    const read = async (file, limit) => {
      const data = await readPrivate(file, limit)
      if (!Buffer.isBuffer(data) || data.length > limit) throw new Error('数据不可用')
      return JSON.parse(data.toString('utf8'))
    }
    const catalog = await read(prefix + 'catalog.json', 512 * 1024)
    if (!dict(catalog) || catalog.format !== 1 || !Array.isArray(catalog.books) ||
      catalog.rev !== revision(catalog.books)) return unavailable
    const permitted = new Map()
    for (const m of catalog.books) {
      if (!dict(m) || !validId(m.id) || m.id === publicId || permitted.has(m.id) ||
        !validRevision(m.rev)) return unavailable
      permitted.set(m.id, m.rev)
    }
    if (op === 'catalog') return { ok: true, catalog }
    if (!permitted.has(id)) return forbidden
    if (permitted.get(id) !== rev) return { ok: false, code: 'STALE_BOOK' }
    const book = await read(prefix + 'books/' + id + '.' + rev + '.json', 2 * 1024 * 1024)
    if (!dict(book) || book.id !== id || revision(book) !== rev) return unavailable
    return { ok: true, book }
  } catch (_) {
    // 不返回服务器文件路径、存储桶信息或解析错误中的内容。
    return unavailable
  }
}

function validState(s) {
  return dict(s) && int(s.at) && int(s.high) && s.at <= s.high &&
    dict(s.done) && Object.keys(s.done).every(k => /^[rb]\d{1,7}-\d{1,7}$/.test(k) && s.done[k] === true) &&
    dict(s.notes) && Object.keys(s.notes).every(k => /^\d{1,7}$/.test(k) &&
      typeof s.notes[k] === 'string' && s.notes[k].length <= 4000) &&
    dict(s.stats) && Object.keys(s.stats).every(k => /^\d{1,7}:\d{1,7}$/.test(k) &&
      ['string', 'number'].includes(typeof s.stats[k]) && /^\d{1,5}$/.test(s.stats[k])) &&
    Object.keys(s).every(k => {
      if (k === 'cleared') return typeof s.cleared === 'boolean'
      if (k === 'atId' || k === 'highId') return int(s[k])
      if (k === 'bookRev') return validRevision(s[k])
      return ['at', 'high', 'done', 'notes', 'stats'].includes(k)
    })
}

// 单册兼容旧版。当前路线由外层 state 保存，只有非活跃分支需要独立进度。
const taskKey = key => typeof key === 'string' && /^[rb]\d{1,7}-\d{1,7}$/.test(key)
const validGoal = goal => Number.isInteger(goal) && goal >= 0 && goal <= 4
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100
const only = (obj, keys) => dict(obj) && Object.keys(obj).every(k => keys.includes(k))
const keyList = list => Array.isArray(list) && list.length <= 16384 &&
  list.every(taskKey) && new Set(list).size === list.length

function validCompanion(c) {
  if (!only(c,['v','goal','active','nodes','pins']) || c.v !== 3 || !validGoal(c.goal) ||
      !Array.isArray(c.nodes) || !c.nodes.length || c.nodes.length > 64 ||
      !Number.isInteger(c.active) || c.active < 0 || c.active >= c.nodes.length ||
      !Array.isArray(c.pins) || c.pins.length > 2048) return false
  for (let i = 0; i < c.nodes.length; i++) {
    const n = c.nodes[i]
    if (!only(n,['name','parent','round','actual','queue','deferred','state','plan','edges']) ||
        typeof n.name !== 'string' || !n.name.trim() || n.name.length > 100 ||
        !Number.isInteger(n.parent) || (i === 0 ? n.parent !== -1 : n.parent < 0 || n.parent >= i) ||
        !Number.isInteger(n.round) || n.round < 1 || n.round > 9999 ||
        !(n.actual === null || percent(n.actual)) || !keyList(n.queue) || !keyList(n.deferred) ||
        (i === c.active ? n.state !== undefined : !validState(n.state))) return false
    if (n.plan !== undefined && !(Number.isInteger(n.plan) && n.plan >= 0 && n.plan <= 5)) return false
    if (n.edges !== undefined && !(Array.isArray(n.edges) && n.edges.length <= 512 &&
        n.edges.every(pair => Array.isArray(pair) && pair.length === 2 && pair[0] !== pair[1] &&
          taskKey(pair[0]) && taskKey(pair[1])))) return false
  }
  return c.pins.every(p => only(p,['c','x','y','label','floor','key']) &&
    Number.isInteger(p.c) && p.c >= 0 && p.c < 100000 &&
    Number.isInteger(p.floor) && p.floor >= 0 && p.floor <= 9 &&
    percent(p.x) && percent(p.y) && typeof p.label === 'string' && p.label.length <= 100 &&
    (p.key === undefined || taskKey(p.key)))
}

function validBody(b) {
  return only(b,['state','snapshots','companion']) &&
    (b.companion === undefined || validCompanion(b.companion)) && validState(b.state) &&
    Array.isArray(b.snapshots) && b.snapshots.length <= 3 && b.snapshots.every(v =>
      dict(v) && Object.keys(v).length === 3 && validState(v.state) &&
      typeof v.name === 'string' && v.name.length <= 100 &&
      (Number.isSafeInteger(v.stamp) || (typeof v.stamp === 'string' && v.stamp.length <= 100)))
}

function summary({ game, at, count, total, updated, rev, goal, cleared }) {
  const row = { id: game, at, count, total, updated, rev }
  if (validGoal(goal)) row.goal = goal
  if (typeof cleared === 'boolean') row.cleared = cleared
  return row
}

async function dispatch(store, owner, event, appId, readPrivate) {
  if (!owner) return { ok: false, code: 'AUTH' }
  if (!dict(event)) return invalid
  const { op, id, rev, at, count, total, body, after } = event
  if ((op !== 'list' || after || event.profile) && event.profile !== owner) {
    return { ok: false, code: 'AUTH' }
  }
  const fullAccess = isLibraryOwner(appId, owner)
  if (op === 'list') {
    if (after && !validId(after)) return invalid
    const data = !fullAccess && after >= publicId ? [] :
      await store.list(owner, after || '', batchSize, fullAccess ? null : publicId)
    const items = data.filter(row => fullAccess || row.game === publicId).map(summary)
    return { ok: true, profile: owner, fullAccess, items, more: fullAccess && items.length === batchSize }
  }
  if (op === 'catalog' || op === 'book') {
    return fullAccess ? privateContent(readPrivate, op, id, rev, event.format === 2 ? 2 : 1) : forbidden
  }
  if (!fullAccess && id !== publicId) return forbidden
  if (!validId(id)) return invalid
  // 历史版本按当前会话的账号和书号查询。恢复时仍需经过普通存档的并发校验。
  if (op === 'history') {
    if (typeof store.history !== 'function') return unavailable
    const rows = await store.history(owner, id)
    return { ok: true, items: rows.map(summary) }
  }
  const current = () => store.read(owner, id)
  if (op === 'get' || op === 'historical') {
    if (op === 'historical') {
      if (!Number.isSafeInteger(event.revision) || event.revision <= 0) return invalid
      if (typeof store.readRevision !== 'function') return unavailable
    }
    const row = op === 'get' ? await current() : await store.readRevision(owner, id, event.revision)
    return { ok: true, entry: row ? { ...summary(row), body: JSON.parse(row.payload) } : null }
  }
  if (op !== 'save' || !int(rev) || !int(at) || !int(count) || !int(total) || count > total ||
      !validBody(body) || at !== body.state.at ||
      (event.goal !== undefined && (!body.companion || event.goal !== body.companion.goal))) return invalid
  // 按字符串整体替换，避免数据库对嵌套字典做局部更新，导致已取消的勾选复活。
  const payload = JSON.stringify(body)
  if (Buffer.byteLength(payload) > 384 * 1024) return invalid
  const data = { at, count, total, payload, updated: Date.now(), rev: rev + 1 }
  if (body.companion) data.goal = body.companion.goal
  const success = row => ({ ok: true, rev: row.rev, updated: row.updated })
  // 上次写入已成功但响应丢失时，重复投递同一内容仍算成功。
  function retryOrConflict(latest) {
    if (latest && latest.rev === data.rev && latest.payload === payload &&
        latest.at === at && latest.count === count && latest.total === total) return success(latest)
    return { ok: false, code: 'CONFLICT', rev: latest ? latest.rev : 0 }
  }
  let failure
  if (rev === 0) {
    // 初次写入也可能并发。只使用唯一主键插入，避免 set 覆盖另一台设备。
    try {
      await store.create(owner, id, data)
      return success(data)
    } catch (err) {
      failure = err
    }
  } else {
    // 只为旧协议额外读取目标版本。写入仍要求同一版本，检查期间发生并发修改会走冲突流程。
    if (!body.companion) {
      const previous = await current()
      if (!previous || previous.rev !== rev) return retryOrConflict(previous)
      if (JSON.parse(previous.payload).companion !== undefined) {
        return { ok:false, code:'UPGRADE_REQUIRED', rev }
      }
    }
    if (await store.update(owner, id, rev, data)) return success(data)
  }
  const latest = await current()
  if (!latest && failure) throw failure
  return retryOrConflict(latest)
}

const mapFilePattern = /^[a-z0-9][a-z0-9._-]{0,79}\.(?:webp|jpg|jpeg|png)$/
const mapMime = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png'
}

async function privateMap(readPrivate, owner, appId, id, file) {
  if (!owner) return { ok: false, code: 'AUTH' }
  if (!isLibraryOwner(appId, owner)) return forbidden
  if (!validId(id) || id === publicId || !mapFilePattern.test(file)) return invalid
  if (!readPrivate) return unavailable
  const ext = file.slice(file.lastIndexOf('.') + 1)
  const limit = 4 * 1024 * 1024
  for (const rel of ['v2/maps/' + id + '/' + file, 'maps/' + id + '/' + file]) {
    try {
      const data = await readPrivate(rel, limit)
      if (!Buffer.isBuffer(data) || !data.length || data.length > limit) continue
      return { ok: true, data, contentType: mapMime[ext] || 'application/octet-stream' }
    } catch (_) {}
  }
  return { ok: false, code: 'NOT_FOUND' }
}

module.exports = { dispatch, hash, privateMap }
