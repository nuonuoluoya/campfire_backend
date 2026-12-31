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
const { buildAll, validateArt } = require('../scripts/verify')

const appId = 'wx-prod-test-app'
const appSecret = 'test-secret-never-log'
const ownerCode = 'owner-code'
const guestCode = 'guest-code'
const ownerProfile = hash(appId, 'wx-openid-' + ownerCode)

// 生成一个满足 JPEG 魔数（FFD8FF ... FFD9）且 >= 4096 字节的测试图片 Base64
const fakeValidJpegBase64 = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.alloc(4200, 0x11),
  Buffer.from([0xff, 0xd9])
]).toString('base64')

function revision(data) {
  const s = JSON.stringify(data)
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return ('00000000' + (h >>> 0).toString(16)).slice(-8)
}

function createSyntheticPrivateDir(includeV2 = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-backend-priv-'))
  fs.mkdirSync(path.join(dir, 'books'), { recursive: true })
  if (includeV2) fs.mkdirSync(path.join(dir, 'v2/books'), { recursive: true })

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

  const targets = includeV2 ? [['', v1Book], ['v2', v2Book]] : [['', v1Book]]
  for (const [sub, body] of targets) {
    const rev = revision(body)
    const meta = {
      id: body.id, title: body.title, version: body.version, tag: '测试', theme: 'green', rev,
      chapters: 1, steps: 1, tasks: 1, total: 1, groups: 1, items: 1, coverIndex: 1, endingKey: 'r0-0'
    }
    const catalog = { format: 1, rev: revision([meta]), books: [meta], art: fakeValidJpegBase64 }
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

test('故障模拟（P0-1）：当 v2 私有书库缺失时，即使 v1 正常，/ready 也必须返回 503', async t => {
  const onlyV1Dir = createSyntheticPrivateDir(false)
  t.after(() => fs.rmSync(onlyV1Dir, { recursive: true, force: true }))
  const { call } = setupProdServer(t, onlyV1Dir)

  const ready = await call('/ready', undefined, '', 'GET')
  assert.equal(ready.status, 503)
  assert.deepEqual(ready.data, { ok: false })
})

test('真实生产后端：/ready 就绪检查、授权账号隔离、v1/v2 私有书库与普通账号 403 拦截', async t => {
  const manifest = buildAll({ backendOnly: true })
  assert.equal(manifest.backendOnly, true)
  const privRoot = createSyntheticPrivateDir(true)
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
  validateArt(v2Cat.data.catalog.art)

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
  const privRoot = createSyntheticPrivateDir(true)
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

test('真实生产后端：GET /map/:bookId/:file 私有地图鉴权、二进制返回、普通账号 403 与目录穿越拦截', async t => {
  const privRoot = createSyntheticPrivateDir(true)
  t.after(() => fs.rmSync(privRoot, { recursive: true, force: true }))
  const mapDir = path.join(privRoot, 'v2/maps/demo-priv')
  fs.mkdirSync(mapDir, { recursive: true })
  const imgBuf = Buffer.from(fakeValidJpegBase64, 'base64')
  fs.writeFileSync(path.join(mapDir, 'area.a1b2c3d4.jpg'), imgBuf)

  const pool = createPool()
  const prevOwner = process.env.JOURNEY_OWNER_PROFILE
  const prevPrivDir = process.env.JOURNEY_PRIVATE_DIR
  process.env.JOURNEY_OWNER_PROFILE = ownerProfile
  process.env.JOURNEY_PRIVATE_DIR = privRoot
  t.mock.method(global, 'fetch', async url => ({
    ok: true,
    json: async () => ({ openid: 'wx-openid-' + url.searchParams.get('js_code'), session_key: 'never' })
  }))
  const handler = createJournal({ pool, appId, appSecret })
  t.after(() => {
    pool.close()
    if (prevOwner === undefined) delete process.env.JOURNEY_OWNER_PROFILE
    else process.env.JOURNEY_OWNER_PROFILE = prevOwner
    if (prevPrivDir === undefined) delete process.env.JOURNEY_PRIVATE_DIR
    else process.env.JOURNEY_PRIVATE_DIR = prevPrivDir
  })

  const rawCall = async (url, method = 'GET', token = '', body = undefined) => {
    const bytes = body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
    const req = Object.assign(Readable.from(bytes.length ? [bytes] : []), {
      url, method,
      headers: { authorization: token ? 'Bearer ' + token : '', 'content-type': 'application/json', 'content-length': bytes.length }
    })
    const res = {}
    await handler(req, {
      writeHead(status, header) { res.status = status; res.header = header },
      end(chunk) { res.body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk || '')) }
    })
    return res
  }
  const ownerToken = JSON.parse((await rawCall('/session', 'POST', '', { code: ownerCode })).body.toString()).token
  const guestToken = JSON.parse((await rawCall('/session', 'POST', '', { code: guestCode })).body.toString()).token

  // 无令牌 401
  assert.equal((await rawCall('/map/demo-priv/area.a1b2c3d4.jpg', 'GET')).status, 401)
  // 普通账号 403 FORBIDDEN
  const denied = await rawCall('/map/demo-priv/area.a1b2c3d4.jpg', 'GET', guestToken)
  assert.equal(denied.status, 403)
  assert.equal(JSON.parse(denied.body.toString()).code, 'FORBIDDEN')
  // 公开书目不能走私有地图接口
  assert.equal((await rawCall('/map/yijian/area.a1b2c3d4.jpg', 'GET', ownerToken)).status, 400)
  // 目录穿越 404
  assert.equal((await rawCall('/map/demo-priv/../catalog.json', 'GET', ownerToken)).status, 404)
  // 授权账号读取私有地图成功，返回原始 JPEG 与 private, no-store
  const ok = await rawCall('/map/demo-priv/area.a1b2c3d4.jpg', 'GET', ownerToken)
  assert.equal(ok.status, 200)
  assert.equal(ok.header['Content-Type'], 'image/jpeg')
  assert.equal(ok.header['Cache-Control'], 'private, no-store')
  assert.equal(ok.body.equals(imgBuf), true)
})

test('故障模拟（P0-2）：缺源稿、缺编号锁、删一补一静默替换、封面替换为 1100 无效字符均必须阻断', t => {
  // 1) validateArt 拒绝 1,100 个无效字符和非图片 Base64
  assert.throws(() => validateArt('x'.repeat(1100)), /Base64|字节/)
  assert.throws(() => validateArt(Buffer.from('not-an-image'.repeat(600)).toString('base64')), /JPEG\/PNG\/WebP/)
  assert.ok(validateArt(fakeValidJpegBase64) > 4096)

  const clientRoot = path.resolve(prodRoot, '../Campfire')
  if (!fs.existsSync(path.join(clientRoot, 'scripts/content.js'))) return
  const contentTool = require(path.join(clientRoot, 'scripts/content'))

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'campfire-gate-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  fs.cpSync(path.join(prodRoot, 'server'), path.join(tmp, 'server'), { recursive: true })
  fs.cpSync(path.join(prodRoot, 'deploy'), path.join(tmp, 'deploy'), { recursive: true })

  // 2) 全部源稿缺失时，默认（requireContent=true）必须阻断，不允许返回 0 册清单
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /缺少本机 content/)

  // 构造 1 册公开 + 11 册私有（含真实 v2 锁与合法 JPEG 封面）
  fs.mkdirSync(path.join(tmp, 'content'), { recursive: true })
  const makeRec = (id, coverIndex) => {
    const D = {
      id, title: '测试 ' + id, version: '1.0', scope: '测试', sources: [],
      chapters: [{ title: '序章', intro: '', steps: [{ id: 0, title: '出发', tip: '', items: [['must', '主线', '首步', '', 0, 'r0-0']] }] }],
      collections: [{ title: '道具', note: '', rows: [['物品', '领取', '', 0, 'b0-0']] }]
    }
    return { tag: '测试', theme: 'green', ...(coverIndex !== undefined ? { coverIndex } : {}), endingKey: 'r0-0', D }
  }
  const locks = {}
  const privIds = Array.from({ length: 11 }, (_, i) => i === 0 ? 'first' : 'priv-' + i)
  for (const id of ['yijian', ...privIds]) {
    const rec = makeRec(id, id === 'yijian' ? undefined : 1)
    fs.writeFileSync(path.join(tmp, 'content', id + '.json'), JSON.stringify(rec, null, 2))
    locks[id] = contentTool.lockPositions(rec.D)
  }
  fs.writeFileSync(path.join(tmp, 'content/private-art.json'), JSON.stringify(fakeValidJpegBase64))

  // 3) 编号锁丢失时禁止静默重建
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /缺少历史编号锁/)

  // 写入完整锁后正常通过
  fs.writeFileSync(path.join(tmp, 'content.lock.json'), JSON.stringify(locks, null, 2))
  const ok = buildAll({ prodRoot: tmp, clientRoot })
  assert.equal(ok.public.count, 1)
  assert.equal(ok.private.count, 11)

  // 4) 删除 first 并补入 replacement 维持 11 册 -> 必须拦截静默替换
  fs.unlinkSync(path.join(tmp, 'content/first.json'))
  fs.writeFileSync(path.join(tmp, 'content/replacement.json'), JSON.stringify(makeRec('replacement', 1), null, 2))
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /历史已锁定书目.*first/)

  // 恢复 first、删掉 replacement，把封面替换成 1,100 无效字符 -> 必须拦截
  fs.unlinkSync(path.join(tmp, 'content/replacement.json'))
  fs.writeFileSync(path.join(tmp, 'content/first.json'), JSON.stringify(makeRec('first', 1), null, 2))
  fs.writeFileSync(path.join(tmp, 'content/private-art.json'), JSON.stringify('!'.repeat(1100)))
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /封面 art/)

  // 5) 地图文件名缺少或错配内容哈希 / 损坏图片 / 残留未引用文件 / 数组下标 after -> 必须阻断发布
  fs.writeFileSync(path.join(tmp, 'content/private-art.json'), JSON.stringify(fakeValidJpegBase64))
  const validJpeg1x1 = Buffer.from(
    'ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9',
    'hex'
  )
  const withBadMap = makeRec('yijian')
  withBadMap.D.chapters[0].steps[0].maps = [{ id: 'm1', title: '图', file: 'area.deadbeef.jpg', after: 0 }]
  fs.writeFileSync(path.join(tmp, 'content/yijian.json'), JSON.stringify(withBadMap, null, 2))
  fs.mkdirSync(path.join(tmp, 'content/maps/yijian'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'content/maps/yijian/area.deadbeef.jpg'), validJpeg1x1)
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /afterKey/)

  delete withBadMap.D.chapters[0].steps[0].maps[0].after
  withBadMap.D.chapters[0].steps[0].maps[0].afterKey = 'r0-0'
  fs.writeFileSync(path.join(tmp, 'content/yijian.json'), JSON.stringify(withBadMap, null, 2))
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /哈希与内容不符/)

  // 伪造魔数的损坏图片阻断
  const realHash = contentTool.mapHash(validJpeg1x1)
  const corruptName = 'area.' + realHash + '.jpg'
  withBadMap.D.chapters[0].steps[0].maps[0].file = corruptName
  fs.writeFileSync(path.join(tmp, 'content/yijian.json'), JSON.stringify(withBadMap, null, 2))
  fs.unlinkSync(path.join(tmp, 'content/maps/yijian/area.deadbeef.jpg'))
  fs.writeFileSync(path.join(tmp, 'content/maps/yijian', corruptName), Buffer.from(fakeValidJpegBase64, 'base64'))
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /已损坏/)

  // 合法图片 + 残留未引用原图 -> 必须阻断
  fs.writeFileSync(path.join(tmp, 'content/maps/yijian', corruptName), validJpeg1x1)
  fs.writeFileSync(path.join(tmp, 'content/maps/yijian/area.jpg'), validJpeg1x1)
  assert.throws(() => buildAll({ prodRoot: tmp, clientRoot }), /未被攻略引用的残留地图文件/)
})
