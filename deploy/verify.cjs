// 在 API 容器内通过 node - 运行。测试使用隔离的连接池，不写入真实会话与存档。
const {createJournal} = require('./index')
const {randomBytes} = require('node:crypto')
const owner = process.env.JOURNEY_OWNER_PROFILE
const other = randomBytes(16).toString('hex')
const check = (ok, msg) => { if (!ok) throw Error(msg) }
async function verify() {
  check(/^[a-f0-9]{32}$/.test(owner) && !process.env.JOURNEY_OWNER_OPENID, 'owner settings')
  check(process.env.WX_APP_ID === 'wxb47eab4b19b12592', 'app id')
  const callAs = account => {
    const pool = {execute: async (sql, args) => {
      if (sql.includes('FROM journey_sessions')) return [[{owner_key: account}]]
      check(sql.startsWith('SELECT') && args[0] === account, 'storage scope')
      if (account !== owner) check(args[1] === 'yijian', 'ordinary storage limit')
      if (sql.includes('FROM journey_save_history') && (args.length === 2 || args[2] === 2)) {
        return [[{game_id:args[1],step_no:1,checked_count:1,total_count:5,updated_ms:123,rev:2,
          payload:JSON.stringify({state:{at:1},snapshots:[]})}]]
      }
      return [[]]
    }}
    const handler = createJournal({pool, appId: process.env.WX_APP_ID, appSecret: 'test'})
    return async (op, data={}) => {
      const req = {url:'/journal', method:'POST', headers:{'content-type':'application/json',
        authorization:'Bearer ' + 'x'.repeat(43)},body:{op, profile:account, ...data}}
      let status, result
      await handler(req, {writeHead(n){status=n}, end(s){result=JSON.parse(s)}})
      return {...result,status}
    }
  }
  const me = callAs(owner), guest = callAs(other)
  check((await me('list')).fullAccess === true, 'owner list')
  check((await guest('list')).fullAccess === false, 'guest list')
  check((await guest('catalog')).code === 'FORBIDDEN', 'guest catalog')
  check((await guest('catalog', {profile: owner})).code === 'AUTH', 'profile mismatch')
  check((await guest('get', {id:'yijian'})).ok, 'public read')
  const history = await guest('history', {id:'yijian'})
  check(history.ok && history.items.length === 1 && history.items[0].rev === 2 &&
    history.items[0].id === 'yijian' && !('body' in history.items[0]) &&
    !('payload' in history.items[0]), 'public history')
  const previous = await guest('historical', {id:'yijian',revision:2})
  check(previous.ok && previous.entry.rev === 2 && previous.entry.body.state.at === 1, 'public historical')
  check((await guest('historical', {id:'yijian',revision:1})).entry === null, 'missing revision')
  const {catalog} = await me('catalog')
  check(catalog && catalog.books.length >= 2, 'private catalog')
  for(const {id,rev} of catalog.books) {
    const book = await me('book', {id,rev})
    check(book.ok && book.book.id === id, 'owner book')
    const stale = await me('book', {id,rev:rev === '00000000' ? 'ffffffff' : '00000000'})
    check(stale.status === 409 && stale.code === 'STALE_BOOK' && !stale.book, 'owner stale book')
    for (const op of ['book','save','get','history','historical']) {
      const denied = await guest(op,{id,rev,revision:2})
      check(denied.status === 403 && denied.code === 'FORBIDDEN', 'guest ' + op)
    }
  }
  console.log('owner_visible='+(1+catalog.books.length)+' ordinary_visible=1 private_denied=true scope_checked=true history_checked=true stale_checked=true')
}
verify().catch(e=>{console.error('access check failed', e.message);process.exitCode=1})
