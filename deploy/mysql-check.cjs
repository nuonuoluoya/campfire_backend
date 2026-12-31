'use strict'

// 只在隔离演练容器执行。输入表须已由 schema.sql 或增量脚本建好。
const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const mysql = require('mysql2/promise')
const createStore = require('./mysql')

async function check() {
  if (!process.env.MYSQL_PWD) throw new Error('Missing drill credentials')
  const pool = mysql.createPool({
    host: '127.0.0.1', user: 'root', password: process.env.MYSQL_PWD,
    database: 'drill', connectionLimit: 4, charset: 'utf8mb4'
  })
  const a = randomBytes(16).toString('hex')
  const b = randomBytes(16).toString('hex')
  const id = 'yijian'
  const store = createStore(pool)
  const make = (rev, at = rev) => ({
    rev, at, count: at, total: 100, updated: Date.now(),
    payload: JSON.stringify({ state: { at, high: at, done: {}, notes: { 0: '演练 🎣' }, stats: {} }, snapshots: [] })
  })
  try {
    const first = make(1)
    await store.create(a, id, first)
    const results = await Promise.all([2, 3].map(at => store.update(a, id, 1, make(2, at))))
    assert.equal(results.filter(Boolean).length, 1)
    assert.equal((await store.read(a, id)).rev, 2)
    assert.deepEqual(await store.readRevision(a, id, 1), { game: id, ...first })
    assert.equal((await store.history(a, id)).length, 1)
    assert.equal((await store.history(a, id))[0].payload, undefined)

    await store.create(b, id, make(1, 50))
    assert.equal(await store.update(b, id, 1, make(2, 51)), true)
    assert.equal((await store.readRevision(b, id, 1)).at, 50)
    assert.equal((await store.readRevision(a, id, 1)).at, 1)
    assert.deepEqual(await store.history(a, 'another'), [])

    for (let rev = 3; rev <= 11; rev++) {
      assert.equal(await store.update(a, id, rev - 1, make(rev)), true)
    }
    const history = async () => (await store.history(a, id)).map(row => row.rev)
    const before = await store.read(a, id)
    const revisions = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
    assert.deepEqual(await history(), revisions)

    // 在真实 DELETE 执行后主动抛错，验证归档、替换和裁剪都回滚。
    const fault = new Error('drill rollback')
    const guarded = createStore({
      async getConnection() {
        const db = await pool.getConnection()
        return {
          beginTransaction: () => db.beginTransaction(), commit: () => db.commit(),
          rollback: () => db.rollback(), release: () => db.release(), destroy: () => db.destroy(),
          async execute(sql, args) {
            const result = await db.execute(sql, args)
            if (sql.startsWith('DELETE FROM journey_save_history')) throw fault
            return result
          }
        }
      }
    })
    await assert.rejects(guarded.update(a, id, 11, make(12)), error => error === fault)
    assert.deepEqual(await store.read(a, id), before)
    assert.deepEqual(await history(), revisions)

    const old = await store.readRevision(a, id, 5)
    const restored = { ...old, rev: 12, updated: Date.now() }
    assert.equal(await store.update(a, id, 11, restored), true)
    assert.deepEqual(await store.read(a, id), restored)
    assert.deepEqual(await history(), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
    // 数据库适配器未查到记录时返回 undefined，HTTP 接口再统一转为 null。
    assert.equal(await store.readRevision(a, id, 1), undefined)
    assert.deepEqual(await store.readRevision(a, id, 11), before)
    assert.equal((await store.readRevision(b, id, 1)).at, 50)
  } finally {
    await pool.end()
  }
}

check().then(() => {
  console.log('PASS mysql concurrency, isolation, rollback, retention, restore')
}).catch(err => {
  const line = /\[stdin\]:(\d+)/.exec(err.stack||'')
  console.error('FAIL mysql drill',err.name,err.code||'',line?line[1]:'')
  process.exitCode = 1
})
