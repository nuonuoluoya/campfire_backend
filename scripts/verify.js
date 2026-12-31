'use strict'

// 发布前强制门禁：测试真实生产后端；若本机存在 content/ 源稿，则同时全量构建书库、校验编号锁与封面资源并生成发布清单。
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')

const prodRoot = path.resolve(__dirname, '..')
const clientRoot = path.resolve(prodRoot, '../Campfire')
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function check(ok, msg) {
  if (!ok) throw new Error('发布门禁失败：' + msg)
}

function checkDeployConfigs() {
  const compose = fs.readFileSync(path.join(prodRoot, 'deploy/compose.production.yaml'), 'utf8')
  check(compose.includes('/ready'), 'compose.production.yaml 必须使用 /ready 真实就绪检查')
  const nginx = fs.readFileSync(path.join(prodRoot, 'deploy/nginx.https.conf'), 'utf8')
  check(nginx.includes('/guides/v2/catalog.json') && nginx.includes('/guides/catalog.json'), 'nginx.https.conf 缺少 v1/v2 目录路由')
}

function buildAll(options = {}) {
  checkDeployConfigs()
  const contentDir = path.join(prodRoot, 'content')
  const hasLocalContent = fs.existsSync(contentDir) && fs.existsSync(path.join(clientRoot, 'scripts/content.js'))
  if (!hasLocalContent) {
    if (options.requireContent) throw new Error('缺少本机 content/ 源稿目录或 ../Campfire 工具脚本')
    return {
      generatedAt: new Date().toISOString(),
      server: {
        'core.js': sha256(path.join(prodRoot, 'server/core.js')),
        'index.js': sha256(path.join(prodRoot, 'server/index.js')),
        'mysql.js': sha256(path.join(prodRoot, 'server/mysql.js'))
      },
      public: { count: 0, books: {} },
      private: { count: 0, artBytes: 0, books: {} }
    }
  }

  const schema = require(path.join(clientRoot, 'miniprogram/data/schema'))
  const content = require(path.join(clientRoot, 'scripts/content'))
  const lockPath = path.join(prodRoot, 'content.lock.json')
  const locks = Object.assign(Object.create(null), fs.existsSync(lockPath) ? JSON.parse(fs.readFileSync(lockPath, 'utf8')) : {})
  const publicIds = require(path.join(clientRoot, 'miniprogram/data/index')).publicIds
  const pubSet = new Set(publicIds)
  const bookFiles = fs.readdirSync(contentDir)
    .filter(f => f.endsWith('.json') && f !== 'private-art.json' && !f.startsWith('_'))
    .sort()

  const pubFiles = bookFiles.filter(f => pubSet.has(f.slice(0, -5)))
  const privFiles = bookFiles.filter(f => !pubSet.has(f.slice(0, -5)))
  check(pubFiles.length === publicIds.length, '公开书目与客户端白名单不一致')
  check(privFiles.length >= 11 || options.allowRemove, '私有书目少于 11 册（实际 ' + privFiles.length + ' 册），禁止静默减册')

  const artPath = path.join(contentDir, 'private-art.json')
  check(fs.existsSync(artPath), '缺少封面资源 content/private-art.json')
  const art = JSON.parse(fs.readFileSync(artPath, 'utf8'))
  check(art && JSON.stringify(art).length > 1000, '封面 art 数据异常或为空')

  const output = new Map()
  const pubRecords = pubFiles.map(f => [f, JSON.parse(fs.readFileSync(path.join(contentDir, f), 'utf8'))])
  const privRecords = privFiles.map(f => [f, JSON.parse(fs.readFileSync(path.join(contentDir, f), 'utf8'))])

  const pubBooks = content.compileExtra(pubRecords, [], locks, output, [], 'static/')
  check(pubBooks.length === publicIds.length && pubBooks.every(b => pubSet.has(b.id)), '公开目录混入了非白名单书目')

  const privBooks = content.compileExtra(privRecords, [], locks, output, [], 'static/private/', { art })
  check(privBooks.every(b => !pubSet.has(b.id)), '私有目录混入了公开书目')
  for (const m of privBooks) {
    check(Number.isSafeInteger(m.coverIndex), '私有书目缺少 coverIndex · ' + m.id)
    check(typeof m.endingKey === 'string' && schema.routeKey.test(m.endingKey), '私有书目缺少 endingKey · ' + m.id)
  }

  for (const m of [...pubBooks, ...privBooks]) {
    check(locks[m.id] && locks[m.id].version === 2 && Array.isArray(locks[m.id].steps), '未启用包含步骤 ID 的 v2 锁 · ' + m.id)
  }

  for (const [rel, body] of output) {
    const dest = path.join(prodRoot, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, body, 'utf8')
  }
  const lockText = JSON.stringify(locks, null, 2) + '\n'
  if (!fs.existsSync(lockPath) || fs.readFileSync(lockPath, 'utf8').replace(/\r\n/g, '\n') !== lockText) {
    if (options.check) throw new Error('content.lock.json 未同步更新')
    fs.writeFileSync(lockPath, lockText, 'utf8')
  }

  const manifest = {
    generatedAt: new Date().toISOString(),
    server: {
      'core.js': sha256(path.join(prodRoot, 'server/core.js')),
      'index.js': sha256(path.join(prodRoot, 'server/index.js')),
      'mysql.js': sha256(path.join(prodRoot, 'server/mysql.js'))
    },
    public: {
      count: pubBooks.length,
      catalogSha256: sha256(path.join(prodRoot, 'static/catalog.json')),
      books: Object.fromEntries(pubBooks.map(m => [m.id, { rev: m.rev, sha256: sha256(path.join(prodRoot, 'static/books', m.id + '.' + m.rev + '.json')) }]))
    },
    private: {
      count: privBooks.length,
      catalogSha256: sha256(path.join(prodRoot, 'static/private/catalog.json')),
      artBytes: Buffer.byteLength(JSON.stringify(art)),
      books: Object.fromEntries(privBooks.map(m => [m.id, { rev: m.rev, sha256: sha256(path.join(prodRoot, 'static/private/books', m.id + '.' + m.rev + '.json')) }]))
    }
  }
  fs.writeFileSync(path.join(prodRoot, 'static/release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

function runTests() {
  const res = spawnSync(process.execPath, ['--test', path.join(prodRoot, 'tests/production-server.test.js')], {
    cwd: prodRoot, stdio: 'inherit'
  })
  if (res.status !== 0) throw new Error('生产后端回归测试未通过，已阻断发布')
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const manifest = buildAll({
    check: args.includes('--check'),
    allowRemove: args.includes('--allow-remove')
  })
  if (!args.includes('--skip-tests')) runTests()
  console.log('发布门禁全部通过：公开 ' + manifest.public.count + ' 册，私有 ' + manifest.private.count +
    ' 册（含封面 art ' + manifest.private.artBytes + ' 字节）。')
}

module.exports = { buildAll, runTests, checkDeployConfigs }
