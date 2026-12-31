'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const { DatabaseSync } = require('node:sqlite')

const prodRoot = path.resolve(__dirname, '..')
const { createJournal } = require('../server/index')
const { hash } = require('../server/core')
const { buildAll } = require('../scripts/verify')

const appId = 'wx-prod-test-app'
const appSecret = 'test-secret-never-log'
const ownerCode = 'owner-code'
const guestCode = 'guest-code'
const ownerProfile = hash(appId, 'wx-openid-' + ownerCode)

function revision(data) {
  const s = JSON.stringify(data)
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return ('00000000' + (h >>> 0).toString(16)).slice(-8)
}

function createSyntheticPrivateDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-backend-priv-'))
  fs.mkdirSync(path.join(dir, 'books'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'v2/books'), { recursive: true })

  const v1Book = {
    id: 'demo-priv', title: '测试私有卷', version: '1.0', scope: '测试', sources: [],
    chapters: [{ title: '序章', intro: '', steps: [{ title: '出发', tip: '', items: [['must', '主线', '测试任务', '', 0]] }] }],
    collections: [{ title: '道具', note: '', rows: [['地图', '领取', '', 0]] }]
  }
  const v2Book = {
    ...v1Book,
    chapters: [{ title: '序章', intro: '', steps: [{ id: 0, title: '出发', tip: '', items: [['must', '主线', '测试任务', '', 0, 'r0-0']] }] }],
    collections: [{ title: '道具', note: '', rows: [['地图', '领取', '', 0, 'b0-0']] }]
  }

  for (const [sub, body] of [['', v1Book], ['v2', v2Book]]) {
    const rev = revision(body)
    const meta = {
      id: body.id, title: body.title, version: body.version, tag: '测试', theme: 'green', rev,
      chapters: 1, steps: 1, tasks: 1, total: 1, groups: 1, items: 1, coverIndex: 1, endingKey: 'r0-0'
    }
    const catalog = { format: 1, rev: revision([meta]), books: [meta], art: { demo: true } }
    const base = sub ? path.join(dir, sub) : dir
    fs.writeFileSync(path.join(base, 'books', `${body.id}.${rev}.json`), JSON.stringify(body), 'utf8')
    fs.writeFileSync(path.join(base, 'catalog.json'), JSON.stringify(catalog), 'utf8')
  }
  return dir
}

function createPool() {
  const db = new DatabaseSync(':memory:')
  const ddl = fs.readFileSync(path.join(prodRoot, 'server/schema.sql'), 'utf8')
    .replaceAll(' CHARACTER SET ascii COLLATE ascii_bin', '')
    .replaceAll(' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4', '')
    .replace(/,\s*INDEX journey_expiry \(expires_ms\)/, '')
  db.exec(ddl)

  const execSql = async (sql, args = []) => {
    const adapted = sql
      .replace(' FOR UPDATE', '')
      .replace('DELETE FROM journey_sessions WHERE expires_ms <= ? LIMIT 100', 'DELETE FROM journey_sessions WHERE expires_ms <= ?')
    const stmt = db.prepare(adapted)
    if (adapted.trimStart().startsWith('SELECT')) return [stmt.all(...args)]
    return [{ affectedRows: stmt.run(...args).changes }]
  }

  return {
    execute: execSql,
    async getConnection() {
      return {
        execute: execSql,
        async beginTransaction() { db.exec('BEGIN') },
        async commit() { db.exec('COMMIT') },
        async rollback() { db.exec('ROLLBACK') },
        release() {},
        destroy() {}
      }
    },
    close() { db.close() }
  }
}

function setupProdServer(t, privateDir) {
  const pool = createPool()
  const prevOwner = process.env.JOURNEY_OWNER_PROFILE
  const prevOpenId = process.env.JOURNEY_OWNER_OPENID
  const prevPrivDir = process.env.JOURNEY_PRIVATE_DIR
  process.env.JOURNEY_OWNER_PROFILE = ownerProfile
  delete process.env.JOURNEY_OWNER_OPENID
  process.env.JOURNEY_PRIVATE_DIR = privateDir

  t.mock.method(global, 'fetch', async url => {
    const code = url.searchParams.get('js_code')
    return {
      ok: true,
      json: async () => ({ openid: 'wx-openid-' + code, session_key: 'secret-session-key' })
    }
  })

  const handler = createJournal({ pool, appId, appSecret })
  t.after(() => {
    pool.close()
    if (prevOwner === undefined) delete process.env.JOURNEY_OWNER_PROFILE
    else process.env.JOURNEY_OWNER_PROFILE = prevOwner
    if (prevOpenId === undefined) delete process.env.JOURNEY_OWNER_OPENID
    else process.env.JOURNEY_OWNER_OPENID = prevOpenId
    if (prevPrivDir === undefined) delete process.env.JOURNEY_PRIVATE_DIR
    else process.env.JOURNEY_PRIVATE_DIR = prevPrivDir
  })

  const call = async (url, data, token = '', method = 'POST') => {
    const bytes = data !== undefined ? Buffer.from(JSON.stringify(data)) : Buffer.alloc(0)
    const req = Object.assign(Readable.from(bytes.length ? [bytes] : []), {
      url, method,
      headers: {
        authorization: token ? 'Bearer ' + token : '',
        'content-type': 'application/json',
        'content-length': bytes.length
      }
    })
    const res = {}
    await handler(req, {
      writeHead(status, header) { res.status = status; res.header = header },
      end(text) { res.data = JSON.parse(text) }
    })
    assert.doesNotMatch(JSON.stringify(res.data), /test-secret-never-log|secret-session-key|wx-openid-/)
    return res
  }

  const login = async code => (await call('/session', { code })).data.token
  return { call, login }
}

test('真实生产后端：/ready 就绪检查、授权账号隔离、v1/v2 私有书库与普通账号 403 拦截', async t => {
  const manifest = buildAll()
  let privRoot
  if (manifest.private.count > 0) {
    privRoot = path.join(prodRoot, 'static/test-private-root')
    fs.rmSync(privRoot, { recursive: true, force: true })
    fs.mkdirSync(path.join(privRoot, 'v2'), { recursive: true })
    fs.cpSync(path.join(prodRoot, 'static/private'), privRoot, { recursive: true })
    fs.cpSync(path.join(prodRoot, 'static/private'), path.join(privRoot, 'v2'), { recursive: true })
  } else {
    privRoot = createSyntheticPrivateDir()
  }
  t.after(() => fs.rmSync(privRoot, { recursive: true, force: true }))

  const { call, login } = setupProdServer(t, privRoot)

  const ready = await call('/ready', undefined, '', 'GET')
  assert.equal(ready.status, 200)
  assert.deepEqual(ready.data, { ok: true })

  const ownerToken = await login(ownerCode)
  const guestToken = await login(guestCode)

  const ownerList = await call('/journal', { op: 'list' }, ownerToken)
  const guestList = await call('/journal', { op: 'list' }, guestToken)
  assert.equal(ownerList.data.fullAccess, true)
  assert.equal(guestList.data.fullAccess, false)

  for (const format of [1, 2]) {
    const deniedCat = await call('/journal', { op: 'catalog', profile: guestList.data.profile, format }, guestToken)
    assert.equal(deniedCat.status, 403)
    assert.equal(deniedCat.data.code, 'FORBIDDEN')
  }
  const deniedSave = await call('/journal', {
    op: 'get', profile: guestList.data.profile, id: 'demo-priv'
  }, guestToken)
  assert.equal(deniedSave.status, 403)
  assert.equal(deniedSave.data.code, 'FORBIDDEN')

  const v1Cat = await call('/journal', { op: 'catalog', profile: ownerProfile, format: 1 }, ownerToken)
  const v2Cat = await call('/journal', { op: 'catalog', profile: ownerProfile, format: 2 }, ownerToken)
  assert.equal(v1Cat.status, 200)
  assert.equal(v2Cat.status, 200)
  assert.ok(v2Cat.data.catalog.books.length >= 1)
  assert.ok(v2Cat.data.catalog.art !== undefined)

  for (const m of v2Cat.data.catalog.books) {
    const res = await call('/journal', { op: 'book', profile: ownerProfile, id: m.id, rev: m.rev, format: 2 }, ownerToken)
    assert.equal(res.status, 200)
    assert.equal(res.data.book.id, m.id)
    assert.equal(res.data.book.chapters[0].steps[0].id, 0)
    assert.equal(res.data.book.chapters[0].steps[0].items[0].length, 6)
    assert.equal(res.data.book.collections[0].rows[0].length, 5)
    const stale = await call('/journal', {
      op: 'book', profile: ownerProfile, id: m.id,
      rev: m.rev === '00000000' ? 'ffffffff' : '00000000', format: 2
    }, ownerToken)
    assert.equal(stale.status, 409)
    assert.equal(stale.data.code, 'STALE_BOOK')
  }
})

test('真实生产后端：v2 存档字段、历史版本事务保留（最多 10 份）与 companion 降级保护', async t => {
  const privRoot = createSyntheticPrivateDir()
  t.after(() => fs.rmSync(privRoot, { recursive: true, force: true }))
  const { call, login } = setupProdServer(t, privRoot)
  const ownerToken = await login(ownerCode)
  const guestToken = await login(guestCode)
  const guestProfile = (await call('/journal', { op: 'list' }, guestToken)).data.profile

  const baseState = (at, revTag) => ({
    at, high: at, atId: at, highId: at, bookRev: '11d8cdcc', cleared: false,
    done: { 'r0-0': true }, notes: { 0: '第 ' + revTag + ' 版' }, stats: {}
  })
  for (let rev = 0; rev < 12; rev++) {
    const saved = await call('/journal', {
      op: 'save', profile: guestProfile, id: 'yijian', rev, at: rev, count: 1, total: 228,
      body: { state: baseState(rev, rev + 1), snapshots: [] }
    }, guestToken)
    assert.equal(saved.status, 200)
    assert.equal(saved.data.rev, rev + 1)
  }
  const hist = await call('/journal', { op: 'history', profile: guestProfile, id: 'yijian' }, guestToken)
  assert.equal(hist.status, 200)
  assert.equal(hist.data.items.length, 10)
  assert.equal(hist.data.items[0].rev, 11)
  assert.equal(hist.data.items[9].rev, 2)

  const oldRev = await call('/journal', { op: 'historical', profile: guestProfile, id: 'yijian', revision: 5 }, guestToken)
  assert.equal(oldRev.status, 200)
  assert.equal(oldRev.data.entry.body.state.notes['0'], '第 5 版')

  const invalid = await call('/journal', {
    op: 'save', profile: guestProfile, id: 'yijian', rev: 12, at: 0, count: 0, total: 228,
    body: { state: { at: 0, high: 0, bookRev: 'bad!', done: {}, notes: {}, stats: {} }, snapshots: [] }
  }, guestToken)
  assert.equal(invalid.status, 400)
  assert.equal(invalid.data.code, 'INVALID')

  const companion = {
    v: 3, goal: 1, active: 0,
    nodes: [{ name: '主线', parent: -1, round: 1, actual: null, queue: ['r0-0'], deferred: [] }],
    pins: [{ c: 0, x: 50, y: 50, label: '起点', floor: 0 }]
  }
  const compSave = await call('/journal', {
    op: 'save', profile: ownerProfile, id: 'demo-priv', rev: 0, at: 0, count: 1, total: 160, goal: 1,
    body: { state: baseState(0, 1), snapshots: [], companion }
  }, ownerToken)
  assert.equal(compSave.status, 200)
  assert.equal(compSave.data.rev, 1)

  const downgradeAttempt = await call('/journal', {
    op: 'save', profile: ownerProfile, id: 'demo-priv', rev: 1, at: 0, count: 1, total: 160,
    body: { state: baseState(0, 2), snapshots: [] }
  }, ownerToken)
  assert.equal(downgradeAttempt.status, 409)
  assert.equal(downgradeAttempt.data.code, 'UPGRADE_REQUIRED')
})
