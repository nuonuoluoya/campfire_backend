'use strict'

// mysql2/promise 连接池。替换存档和保留旧版本必须在同一连接、同一事务内完成。
function createStore(pool) {
  async function run(sql, args, db = pool) {
    const [result] = await db.execute(sql, args)
    return result
  }
  async function transact(fn) {
    if (typeof pool.getConnection !== 'function') throw new Error('更新存档需要事务连接池')
    const db = await pool.getConnection()
    let reusable = true
    try {
      await db.beginTransaction()
      const result = await fn(db)
      await db.commit()
      return result
    } catch (err) {
      try { await db.rollback() } catch (_) {
        reusable = false
        db.destroy()
      }
      throw err
    } finally {
      if (reusable) db.release()
    }
  }
  const fields = 'game_id, step_no, checked_count, total_count, updated_ms, rev'
  const columns = 'owner_key,' + fields + ',payload'
  // 旧库无需改表，目标和分支进度由同一份 JSON 原子更新。摘要仅返回一个目标编号。
  const projected = fields + ", CASE WHEN JSON_VALID(payload) THEN JSON_EXTRACT(payload,'$.companion.goal') END AS goal" +
    ", CASE WHEN JSON_VALID(payload) THEN JSON_EXTRACT(payload, '$.state.cleared') END AS cleared"
  const versions = 10
  function entry(row) {
    const item = {
      game: row.game_id, at: Number(row.step_no), count: Number(row.checked_count),
      total: Number(row.total_count), updated: Number(row.updated_ms), rev: Number(row.rev)
    }
    if (row.goal != null) item.goal = Number(row.goal)
    if ([true, 1, 'true', '1'].includes(row.cleared)) item.cleared = true
    else if ([false, 0, 'false', '0'].includes(row.cleared)) item.cleared = false
    return item
  }
  const args = d => [d.at, d.count, d.total, d.updated, d.rev, d.payload]
  return {
    async list(owner, after, size, only) {
      if (size !== 80) throw new Error('不支持的分页大小')
      if (only) {
        const rows = await run('SELECT ' + projected + ' FROM journey_saves ' +
          'WHERE owner_key=? AND game_id=?', [owner, only])
        return rows.map(entry)
      }
      const rows = await run('SELECT ' + projected + ' FROM journey_saves ' +
        'WHERE owner_key=? AND game_id>? ORDER BY game_id ASC LIMIT 80', [owner, after])
      return rows.map(entry)
    },
    async read(owner, game) {
      const [row] = await run('SELECT ' + projected + ',payload FROM journey_saves ' +
        'WHERE owner_key=? AND game_id=?', [owner, game])
      return row && { ...entry(row), payload: row.payload }
    },
    async history(owner, game) {
      const rows = await run('SELECT ' + projected + ' FROM journey_save_history ' +
        'WHERE owner_key=? AND game_id=? ORDER BY rev DESC LIMIT ' + versions, [owner, game])
      return rows.map(entry)
    },
    async readRevision(owner, game, revision) {
      const [row] = await run('SELECT ' + projected + ',payload FROM journey_save_history ' +
        'WHERE owner_key=? AND game_id=? AND rev=?', [owner, game, revision])
      return row && { ...entry(row), payload: row.payload }
    },
    create(owner, game, data) {
      return run('INSERT INTO journey_saves (' + columns + ') ' +
        'VALUES (?,?,?,?,?,?,?,?)', [owner, game, ...args(data)])
    },
    async update(owner, game, rev, data) {
      return transact(async db => {
        const key = [owner, game]
        const [current] = await run('SELECT rev FROM journey_saves ' +
          'WHERE owner_key=? AND game_id=? FOR UPDATE', key, db)
        // 原版本不符时不写历史。由上层区分并发冲突和回执丢失后的重复投递。
        if (!current || Number(current.rev) !== rev) return false
        const condition = ' WHERE owner_key=? AND game_id=? AND rev=?'
        const snapshot = await run('INSERT INTO journey_save_history (' + columns + ') ' +
          'SELECT ' + columns + ' FROM journey_saves' + condition, [...key, rev], db)
        if (snapshot.affectedRows !== 1) throw new Error('存档历史保存失败')
        const result = await run('UPDATE journey_saves SET step_no=?,checked_count=?,total_count=?,' +
          'updated_ms=?,rev=?,payload=?' + condition, [...args(data), ...key, rev], db)
        if (result.affectedRows !== 1) throw new Error('存档更新未提交')
        // 支持中间存在版本空档的旧库，按实际记录数保留最近十份，不依赖客户端时间。
        const [cutoff] = await run('SELECT rev FROM journey_save_history ' +
          'WHERE owner_key=? AND game_id=? ORDER BY rev DESC LIMIT 1 OFFSET ' + versions, key, db)
        if (cutoff) await run('DELETE FROM journey_save_history ' +
          'WHERE owner_key=? AND game_id=? AND rev<=?', [...key, cutoff.rev], db)
        return true
      })
    },
    async issue(digest, owner, now, expires) {
      await run('DELETE FROM journey_sessions WHERE expires_ms <= ? LIMIT 100', [now])
      await run('INSERT INTO journey_sessions (token_hash,owner_key,expires_ms) VALUES (?,?,?)',
        [digest, owner, expires])
    },
    async authenticate(digest, now) {
      const [row] = await run('SELECT owner_key FROM journey_sessions ' +
        'WHERE token_hash=? AND expires_ms>?', [digest, now])
      return row && row.owner_key
    }
  }
}
module.exports = createStore
