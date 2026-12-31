// 在 API 容器内通过 node - 运行。测试使用隔离的连接池，不写入真实会话与存档。
// 同时验收 v1（旧客户端通道）与 v2（稳定编号通道）私有书库、鉴权、历史版本与过期校验。
const { createJournal } = require('./index')
const { randomBytes } = require('node:crypto')
const owner = process.env.JOURNEY_OWNER_PROFILE
const other = randomBytes(16).toString('hex')
const check = (ok, msg) => { if (!ok) throw Error(msg) }

function isValidImageBase64(str) {
  if (typeof str !== 'string' || str.length < 100 || !/^[A-Za-z0-9+/]+=*$/.test(str)) return false
  const buf = Buffer.from(str, 'base64')
  if (buf.length < 1024) return false
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9
  const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  return isJpeg || isPng || isWebp
}

async function verify() {
  check(/^[a-f0-9]{32}$/.test(owner) && !process.env.JOURNEY_OWNER_OPENID, 'owner settings')
  check(process.env.WX_APP_ID === 'wxb47eab4b19b12592', 'app id')
  const callAs = account => {
    const pool = {
      execute: async (sql, args) => {
        if (sql.includes('FROM journey_sessions')) return [[{ owner_key: account }]]
        check(sql.startsWith('SELECT') && args[0] === account, 'storage scope')
        if (account !== owner) check(args[1] === 'yijian', 'ordinary storage limit')
        if (sql.includes('FROM journey_save_history') && (args.length === 2 || args[2] === 2)) {
          return [[{
            game_id: args[1], step_no: 1, checked_count: 1, total_count: 5, updated_ms: 123, rev: 2,
            payload: JSON.stringify({ state: { at: 1 }, snapshots: [] })
          }]]
        }
        return [[]]
      }
    }
    const handler = createJournal({ pool, appId: process.env.WX_APP_ID, appSecret: 'test' })
    return async (op, data = {}) => {
      const req = {
        url: '/journal', method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + 'x'.repeat(43) },
        body: { op, profile: account, ...data }
      }
      let status, result
      await handler(req, { writeHead(n) { status = n }, end(s) { result = JSON.parse(s) } })
      return { ...result, status }
    }
  }
  const me = callAs(owner), guest = callAs(other)
  check((await me('list')).fullAccess === true, 'owner list')
  check((await guest('list')).fullAccess === false, 'guest list')
  check((await guest('catalog')).code === 'FORBIDDEN', 'guest v1 catalog')
  check((await guest('catalog', { format: 2 })).code === 'FORBIDDEN', 'guest v2 catalog')
  check((await guest('catalog', { profile: owner })).code === 'AUTH', 'profile mismatch')
  check((await guest('get', { id: 'yijian' })).ok, 'public read')
  const history = await guest('history', { id: 'yijian' })
  check(history.ok && history.items.length === 1 && history.items[0].rev === 2 &&
    history.items[0].id === 'yijian' && !('body' in history.items[0]) &&
    !('payload' in history.items[0]), 'public history')
  const previous = await guest('historical', { id: 'yijian', revision: 2 })
  check(previous.ok && previous.entry.rev === 2 && previous.entry.body.state.at === 1, 'public historical')
  check((await guest('historical', { id: 'yijian', revision: 1 })).entry === null, 'missing revision')

  // 同时验证 v1 与 v2 两套私有书库
  const counts = {}
  for (const format of [1, 2]) {
    const tag = 'v' + format
    const { ok, catalog } = await me('catalog', format === 2 ? { format: 2 } : {})
    check(ok && catalog && catalog.books.length >= 2, tag + ' private catalog')
    if (catalog.art !== undefined) check(isValidImageBase64(catalog.art), tag + ' private art image')
    counts[tag] = catalog.books.length
    for (const m of catalog.books) {
      const { id, rev } = m
      const reqData = format === 2 ? { id, rev, format: 2 } : { id, rev }
      const book = await me('book', reqData)
      check(book.ok && book.book.id === id, tag + ' owner book ' + id)
      if (format === 2) {
        check(book.book.chapters[0].steps[0].id === 0, 'v2 step.id ' + id)
        check(book.book.chapters[0].steps[0].items[0].length === 6, 'v2 item id ' + id)
        check(book.book.collections[0].rows[0].length === 5, 'v2 collection id ' + id)
        check(typeof m.endingKey === 'string' && /^r\d+-\d+$/.test(m.endingKey), 'v2 endingKey ' + id)
      }
      const stale = await me('book', { ...reqData, rev: rev === '00000000' ? 'ffffffff' : '00000000' })
      check(stale.status === 409 && stale.code === 'STALE_BOOK' && !stale.book, tag + ' owner stale book ' + id)
      for (const op of ['book', 'save', 'get', 'history', 'historical']) {
        const denied = await guest(op, { ...reqData, revision: 2 })
        check(denied.status === 403 && denied.code === 'FORBIDDEN', tag + ' guest ' + op + ' ' + id)
      }
    }
  }
  check(counts.v2 >= counts.v1, 'v2 book count >= v1')
  console.log('owner_visible=' + (1 + counts.v2) + ' v1_private=' + counts.v1 + ' v2_private=' + counts.v2 +
    ' ordinary_visible=1 private_denied=true scope_checked=true history_checked=true stale_checked=true')
}

verify().catch(e => { console.error('access check failed', e.message); process.exitCode = 1 })
