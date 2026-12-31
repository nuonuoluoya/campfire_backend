'use strict'

const http = require('node:http')
const { createHash, randomBytes } = require('node:crypto')
const { readFileSync } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { dispatch, hash, privateMap } = require('./core')
const createStore = require('./mysql')
const ttl = 1800
const digest = token => createHash('sha256').update(token).digest('hex')

function error(status, code) {
  return Object.assign(new Error(code), { status, publicCode: code })
}

async function exchangeCode(appId, appSecret, code) {
  const url = new URL('https://api.weixin.qq.com/sns/jscode2session')
  url.search = new URLSearchParams({ appid: appId, secret: appSecret, js_code: code,
    grant_type: 'authorization_code' }).toString()
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(7000) })
  if (!r.ok) throw error(502, 'WECHAT')
  const result = await r.json()
  if (result.errcode === 45011) throw error(429, 'LIMIT')
  if (result.errcode === 40029 || result.errcode === 40226) throw error(401, 'LOGIN')
  if (result.errcode || !result.openid || typeof result.openid !== 'string') throw error(502, 'WECHAT')
  // 不保留、传递或记录微信 session_key。
  return hash(appId, result.openid)
}

async function parse(req, limit) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw error(415, 'TYPE')
  }
  if (Number(req.headers['content-length']) > limit) throw error(413, 'SIZE')
  if (req.body !== undefined) {
    if (Buffer.byteLength(JSON.stringify(req.body)) > limit) throw error(413, 'SIZE')
    return req.body
  }
  let bytes = 0
  const parts = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw error(413, 'SIZE')
    parts.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) }
  catch (_) { throw error(400, 'INVALID') }
}

function send(response, status, result) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
  response.end(JSON.stringify(result))
}

// 目录由运维指定，调用方仅能提供 core.js 通过目录核准的书号和版本。
async function readPrivate(filename, limit) {
  const base = process.env.JOURNEY_PRIVATE_DIR || path.resolve(__dirname, '../private')
  if (!path.isAbsolute(base)) throw new Error('私有目录路径无效')
  const root = await fs.realpath(base)
  const file = path.join(root, filename)
  const real = await fs.realpath(file)
  if (file !== real) throw new Error('不允许使用文件链接')
  const info = await fs.stat(file)
  if (!info.isFile() || info.size > limit) throw new Error('文件无效')
  return fs.readFile(file)
}

// 容器探针只返回布尔值。合并并发检查，避免每次探测都打开数据库连接。
function readiness(pool) {
  let pending, expires = 0
  async function check() {
    // 仅预检查询能力。此查询不扫描存档正文，也能及早发现数据库缺少目标摘要所需的 JSON 函数。
    await pool.execute("SELECT owner_key, game_id, rev, JSON_VALID(payload), JSON_EXTRACT(payload,'$.companion.goal') FROM journey_saves LIMIT 0", [])
    await pool.execute('SELECT owner_key, game_id, rev, payload FROM journey_save_history LIMIT 0', [])
    await pool.execute('SELECT token_hash, owner_key, expires_ms FROM journey_sessions LIMIT 0', [])
    if (process.env.JOURNEY_OWNER_PROFILE || process.env.JOURNEY_OWNER_OPENID) {
      for (const file of ['catalog.json', 'v2/catalog.json']) {
        const catalog = JSON.parse((await readPrivate(file, 512 * 1024)).toString('utf8'))
        if (catalog.format !== 1 || !Array.isArray(catalog.books) || !catalog.books.length || !catalog.rev) {
          return false
        }
      }
    }
    return true
  }
  return () => {
    if (pending && Date.now() < expires) return pending
    expires = Date.now() + 10000
    let timer
    pending = Promise.race([check(), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), 2800)
    })]).catch(() => false).finally(() => clearTimeout(timer))
    return pending
  }
}

// 只按操作汇总计数、耗时和状态，不记录请求内容、标识或原始异常。
function summaryLog() {
  const groups = new Map()
  const timer = setInterval(() => {
    for (const [op, g] of groups) console.log(JSON.stringify({op, ...g}))
    groups.clear()
  }, 60000)
  timer.unref()
  return (op, status, ms) => {
    const g = groups.get(op) || {requests:0, errors:0, conflicts:0, serverErrors:0, totalMs:0, maxMs:0}
    g.requests++
    g.errors += Number(status >= 400)
    g.conflicts += Number(status === 409 && op === 'save')
    g.serverErrors += Number(status >= 500)
    g.totalMs += ms
    g.maxMs = Math.max(ms, g.maxMs)
    groups.set(op, g)
  }
}

// 可直接作为 Node.js 请求处理函数或 Express 子路径中间件使用。
function createJournal({ pool, appId, appSecret, metrics }) {
  if (!pool || typeof pool.execute !== 'function' || !appId || !appSecret) {
    throw new Error('需要数据库连接池、微信 AppID 和 AppSecret')
  }
  const store = createStore(pool)
  const ready = readiness(pool)
  return async function journal(req, res) {
    try {
      if (req.url === '/health' && req.method === 'GET') return send(res, 200, { ok: true })
      if (req.url === '/ready' && req.method === 'GET') {
        const ok = await ready()
        return send(res, ok ? 200 : 503, { ok })
      }
      const mapMatch = req.method === 'GET' && /^\/map\/([a-z][a-z0-9_-]{0,39})\/([a-z0-9][a-z0-9._-]{0,79}\.(?:webp|jpg|jpeg|png))$/.exec(req.url)
      if (mapMatch) {
        let op = 'map'
        if (metrics) {
          const start = Date.now()
          res.once('finish', () => metrics(op, res.statusCode, Date.now() - start))
        }
        const match = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization || '')
        const owner = match && await store.authenticate(digest(match[1]), Date.now())
        if (!owner) throw error(401, 'SESSION')
        const result = await privateMap(readPrivate, owner, appId, mapMatch[1], mapMatch[2])
        if (!result.ok) {
          const status = ({ AUTH: 403, FORBIDDEN: 403, INVALID: 400, NOT_FOUND: 404, UNAVAILABLE: 503 })[result.code] || 503
          return send(res, status, result)
        }
        res.writeHead(200, {
          'Content-Type': result.contentType,
          'Content-Length': result.data.length,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff'
        })
        return res.end(result.data)
      }
      if (!['/session', '/journal'].includes(req.url)) throw error(404, 'PATH')
      let op = req.url.slice(1)
      if (metrics) {
        const start = Date.now()
        res.once('finish', () => metrics(op, res.statusCode, Date.now() - start))
      }
      if (req.method !== 'POST') throw error(405, 'METHOD')
      if (req.url === '/session') {
        const body = await parse(req, 1024)
        if (!body || Object.keys(body).length !== 1 || typeof body.code !== 'string' ||
            !/^[A-Za-z0-9_-]{1,256}$/.test(body.code)) throw error(400, 'INVALID')
        const owner = await exchangeCode(appId, appSecret, body.code)
        const token = randomBytes(32).toString('base64url')
        const now = Date.now()
        await store.issue(digest(token), owner, now, now + ttl * 1000)
        return send(res, 200, { ok: true, token, expiresIn: ttl })
      }
      const match = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization || '')
      const owner = match && await store.authenticate(digest(match[1]), Date.now())
      if (!owner) throw error(401, 'SESSION')
      const event = await parse(req, 512 * 1024)
      if (['list','get','save','book','catalog','history','historical'].includes(event?.op)) op = event.op
      const result = await dispatch(store, owner, event, appId, readPrivate)
      const status = result.ok ? 200 :
        ({ AUTH: 403, FORBIDDEN: 403, INVALID: 400, CONFLICT: 409, UPGRADE_REQUIRED: 409,
          STALE_BOOK: 409, UNAVAILABLE: 503 })[result.code]
      return send(res, status, result)
    } catch (err) {
      // 不回传或打印含凭证的上游 URL、SQL 参数及用户笔记。
      if (err.publicCode) return send(res, err.status, { ok: false, code: err.publicCode })
      return send(res, 503, { ok: false, code: 'UNAVAILABLE' })
    }
  }
}

module.exports = { createJournal, summaryLog }

if (require.main === module) {
  const env = process.env
  const required = ['WX_APP_ID', 'WX_APP_SECRET', 'DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']
  const missing = required.filter(k => !env[k])
  if (missing.length) throw new Error('缺少环境变量 ' + missing.join(', '))
  const pool = require('mysql2/promise').createPool({
    host: env.DB_HOST, port: Number(env.DB_PORT || 3306), user: env.DB_USER,
    database: env.DB_NAME, password: env.DB_PASSWORD, charset: 'utf8mb4',
    connectionLimit: 8, queueLimit: 100, connectTimeout: 5000,
    ssl: env.DB_CA_FILE ? { ca: readFileSync(env.DB_CA_FILE), rejectUnauthorized: true } : undefined
  })
  const handler = createJournal({ pool, appId: env.WX_APP_ID, appSecret: env.WX_APP_SECRET, metrics: summaryLog() })
  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, handler)
  // Docker 内允许显式开启容器网络，宿主机发布端口依然只绑定回环地址。
  const host = env.HOST === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  server.listen(Number(env.PORT || 8787), host, () => console.log('行旅手记服务已启动，监听 ' + host))
  process.once('SIGTERM', () => server.close(() => pool.end()))
}
