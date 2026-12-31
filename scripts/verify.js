'use strict'

// 发布前强制门禁：
// - 默认严格模式（requireContent=true）：必须具备本机全部源稿、现有 content.lock.json、真实封面图片，禁止静默删册或删一补一。
// - 传 --backend-only 仅用于无私有源稿的纯后端 CI 测试（不可用于生产发布）。
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')

const defaultProdRoot = path.resolve(__dirname, '..')
const defaultClientRoot = path.resolve(defaultProdRoot, '../Campfire')
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

function check(ok, msg) {
  if (!ok) throw new Error('发布门禁失败：' + msg)
}

function validateArt(art) {
  check(typeof art === 'string' && art.length >= 4096 && /^[A-Za-z0-9+/]+=*$/.test(art),
    '封面 art 不是合法的 Base64 图片字符串')
  const buf = Buffer.from(art, 'base64')
  check(buf.length >= 4096, '封面 art 解码后字节过小（' + buf.length + ' 字节）')
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff &&
    buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9
  const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  check(isJpeg || isPng || isWebp, '封面 art 不是有效的 JPEG/PNG/WebP 图片文件')
  return buf.length
}

function checkDeployConfigs(prodRoot = defaultProdRoot) {
  const compose = fs.readFileSync(path.join(prodRoot, 'deploy/compose.production.yaml'), 'utf8')
  check(compose.includes('/ready'), 'compose.production.yaml 必须使用 /ready 真实就绪检查')
  const nginx = fs.readFileSync(path.join(prodRoot, 'deploy/nginx.https.conf'), 'utf8')
  check(nginx.includes('/guides/v2/catalog.json') && nginx.includes('/guides/catalog.json'), 'nginx.https.conf 缺少 v1/v2 目录路由')
  check(nginx.includes('/guides/v2/maps/') && nginx.includes('/journey/map/'), 'nginx.https.conf 缺少公开/私有地图路由')
  check(nginx.includes('limit_req_zone') && nginx.includes('zone=campfire_session') && nginx.includes('zone=campfire_journal'),
    'nginx.https.conf 缺少 /journey/session 与 /journey/journal 限流配置')
  const indexSrc = fs.readFileSync(path.join(prodRoot, 'server/index.js'), 'utf8')
  check(indexSrc.includes('v2/catalog.json'), 'server/index.js /ready 探针必须同时校验 v2/catalog.json')
  const verifySrc = fs.readFileSync(path.join(prodRoot, 'deploy/verify.cjs'), 'utf8')
  check(verifySrc.includes('format: 2'), 'deploy/verify.cjs 必须验收 format: 2 的 v2 私有书库')
}

function parseAllowedRemovals(allowRemove) {
  if (!allowRemove) return new Set()
  if (Array.isArray(allowRemove)) return new Set(allowRemove.filter(Boolean))
  if (typeof allowRemove === 'string') return new Set(allowRemove.split(',').map(s => s.trim()).filter(Boolean))
  return new Set()
}

function buildAll(options = {}) {
  const prodRoot = options.prodRoot || defaultProdRoot
  const clientRoot = options.clientRoot || defaultClientRoot
  const requireContent = options.requireContent !== undefined ? options.requireContent : !options.backendOnly
  checkDeployConfigs(prodRoot)

  const contentDir = path.join(prodRoot, 'content')
  const hasLocalContent = fs.existsSync(contentDir) && fs.existsSync(path.join(clientRoot, 'scripts/content.js'))
  if (options.backendOnly || !hasLocalContent) {
    if (requireContent) {
      throw new Error('发布门禁失败：缺少本机 content/ 源稿目录或 ../Campfire 构建脚本（纯后端单测请显式使用 --backend-only）')
    }
    return {
      generatedAt: new Date().toISOString(),
      backendOnly: true,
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
  check(fs.existsSync(lockPath), '缺少历史编号锁 content.lock.json，禁止在无锁状态下静默重建并发布')
  const locks = Object.assign(Object.create(null), JSON.parse(fs.readFileSync(lockPath, 'utf8')))
  const lockedIds = Object.keys(locks)
  check(lockedIds.length > 0, 'content.lock.json 为空，禁止无历史锁发布')

  const publicIds = require(path.join(clientRoot, 'miniprogram/data/index')).publicIds
  const pubSet = new Set(publicIds)
  const bookFiles = fs.readdirSync(contentDir)
    .filter(f => f.endsWith('.json') && f !== 'private-art.json' && !f.startsWith('_'))
    .sort()
  const presentIds = new Set(bookFiles.map(f => f.slice(0, -5)))

  // 逐 ID 核对历史已锁定书目，阻止“删一补一”维持总册数的静默替换！
  const allowedRemove = parseAllowedRemovals(options.allowRemove)
  const missingLocked = lockedIds.filter(id => !presentIds.has(id) && !allowedRemove.has(id))
  check(missingLocked.length === 0,
    '以下历史已锁定书目在 content/ 中消失（禁止静默移除或替换）：' + missingLocked.join(', ') +
    '。如确需下架请显式传 --allow-remove ' + missingLocked.join(','))

  const pubFiles = bookFiles.filter(f => pubSet.has(f.slice(0, -5)))
  const privFiles = bookFiles.filter(f => !pubSet.has(f.slice(0, -5)))
  check(pubFiles.length === publicIds.length, '公开书目与客户端白名单不一致')
  check(privFiles.length >= 11 || allowedRemove.size > 0,
    '私有书目少于 11 册（实际 ' + privFiles.length + ' 册），禁止静默减册')

  const artPath = path.join(contentDir, 'private-art.json')
  check(fs.existsSync(artPath), '缺少封面资源 content/private-art.json')
  const art = JSON.parse(fs.readFileSync(artPath, 'utf8'))
  validateArt(art)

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
  const collectMaps = (recs, outBase) => {
    const mapHashes = {}
    for (const [, rec] of recs) {
      for (const ch of rec.D.chapters || []) {
        for (const st of ch.steps || []) {
          for (const m of st.maps || []) {
            check(!(Number.isInteger(m.after) && m.after >= 0 && !m.afterKey),
              '地图仍使用数组下标 after 定位，请先运行 content.js 迁移为 afterKey · ' + rec.D.id + '/' + m.id)
          }
        }
      }
      const files = content.collectMapFiles(rec.D)
      content.checkUnreferencedMaps(contentDir, rec.D.id, files)
      if (!files.length) continue
      mapHashes[rec.D.id] = {}
      for (const name of files) {
        const src = path.join(contentDir, 'maps', rec.D.id, name)
        check(fs.existsSync(src), '缺少攻略引用的地图文件 · ' + rec.D.id + '/' + name)
        const buf = fs.readFileSync(src)
        content.validateMapImage(buf, rec.D.id + '/' + name)
        content.verifyMapHash(name, buf, rec.D.id + '/' + name)
        const dest = path.join(prodRoot, outBase, 'maps', rec.D.id, name)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, buf)
        mapHashes[rec.D.id][name] = sha256(dest)
      }
    }
    return mapHashes
  }
  const publicMaps = collectMaps(pubRecords, 'static')
  const privateMaps = collectMaps(privRecords, 'static/private')
  const lockText = JSON.stringify(locks, null, 2) + '\n'
  if (fs.readFileSync(lockPath, 'utf8').replace(/\r\n/g, '\n') !== lockText) {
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
    deploy: {
      'verify.cjs': sha256(path.join(prodRoot, 'deploy/verify.cjs'))
    },
    public: {
      count: pubBooks.length,
      catalogSha256: sha256(path.join(prodRoot, 'static/catalog.json')),
      books: Object.fromEntries(pubBooks.map(m => [m.id, { rev: m.rev, sha256: sha256(path.join(prodRoot, 'static/books', m.id + '.' + m.rev + '.json')) }])),
      maps: publicMaps
    },
    private: {
      count: privBooks.length,
      catalogSha256: sha256(path.join(prodRoot, 'static/private/catalog.json')),
      artBytes: Buffer.byteLength(JSON.stringify(art)),
      books: Object.fromEntries(privBooks.map(m => [m.id, { rev: m.rev, sha256: sha256(path.join(prodRoot, 'static/private/books', m.id + '.' + m.rev + '.json')) }])),
      maps: privateMaps
    }
  }
  fs.writeFileSync(path.join(prodRoot, 'static/release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

function runTests(prodRoot = defaultProdRoot) {
  const res = spawnSync(process.execPath, ['--test', path.join(prodRoot, 'tests/production-server.test.js')], {
    cwd: prodRoot, stdio: 'inherit'
  })
  if (res.status !== 0) throw new Error('生产后端回归测试未通过，已阻断发布')
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const opt = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] || '' : undefined
  const backendOnly = args.includes('--backend-only')
  const manifest = buildAll({
    check: args.includes('--check'),
    backendOnly,
    allowRemove: opt('--allow-remove')
  })
  if (!args.includes('--skip-tests')) runTests()
  console.log(backendOnly
    ? '纯后端门禁与回归测试通过（--backend-only 模式，不用于发布书库）。'
    : '发布门禁全部通过：公开 ' + manifest.public.count + ' 册，私有 ' + manifest.private.count +
      ' 册（含封面 art ' + manifest.private.artBytes + ' 字节）。')
}

module.exports = { buildAll, runTests, checkDeployConfigs, validateArt }
