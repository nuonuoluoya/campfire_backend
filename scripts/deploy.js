'use strict'

// 安全单向部署脚本：强制完整源稿门禁 -> 远端自动备份 -> 上传并逐文件校验 SHA-256 -> 重建 API -> v1+v2 线上验收；失败自动回滚。
// SSH 连接信息通过环境变量注入，严禁在脚本中硬编码密码。
// 用法：
//   $env:CAMPFIRE_SSH_HOST='<YOUR_SERVER_IP>'; $env:CAMPFIRE_SSH_USER='root'; $env:CAMPFIRE_SSH_KEY='~/.ssh/id_ed25519'
//   node scripts/deploy.js [--dry-run] [--allow-remove id1,id2]
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { buildAll, runTests } = require('./verify')

const prodRoot = path.resolve(__dirname, '..')
const host = process.env.CAMPFIRE_SSH_HOST
const user = process.env.CAMPFIRE_SSH_USER || 'root'
const port = process.env.CAMPFIRE_SSH_PORT || '22'
const key = process.env.CAMPFIRE_SSH_KEY || ''

function sshArgs(isScp = false) {
  const args = ['-o', 'StrictHostKeyChecking=accept-new', isScp ? '-P' : '-p', port]
  if (key) args.push('-i', key)
  return args
}

function run(cmd, args, input) {
  const res = spawnSync(cmd, args, { input, encoding: 'utf8', stdio: input !== undefined ? ['pipe', 'inherit', 'inherit'] : 'inherit' })
  if (res.status !== 0) throw new Error(cmd + ' 执行失败，退出码 ' + res.status)
}

function main() {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const allowRemove = args.includes('--allow-remove') ? args[args.indexOf('--allow-remove') + 1] || '' : undefined

  // 生产发布强制要求完整本机源稿、编号锁与真实封面资源，禁止 0 册清单通过
  const manifest = buildAll({ requireContent: true, allowRemove })
  if (manifest.public.count < 1 || manifest.private.count < 1) {
    throw new Error('发布清单异常：公开或私有书目为空，已阻断部署')
  }
  runTests()
  console.log('本地门禁与生产后端回归测试通过，发布清单已就绪。')
  if (dryRun) {
    console.log('--dry-run 模式：未连接远端服务器。')
    return
  }
  if (!host) throw new Error('请设置环境变量 CAMPFIRE_SSH_HOST（及可选 CAMPFIRE_SSH_USER / CAMPFIRE_SSH_PORT / CAMPFIRE_SSH_KEY）')
  const target = user + '@' + host
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backupDir = '/var/lib/campfire/backup-release-' + stamp

  // 1) 远端先全量备份当前运行版本、verify.cjs 与 v2 书库
  run('ssh', [...sshArgs(), target, 'tr -d "\\r" | bash -s'], [
    'set -euo pipefail',
    'mkdir -m 700 -p ' + backupDir + '/server ' + backupDir + '/deploy ' + backupDir + '/guides-v2 ' + backupDir + '/private-v2',
    'cp -a /opt/campfire/server/. ' + backupDir + '/server/',
    'cp -a /opt/campfire/deploy/verify.cjs ' + backupDir + '/deploy/verify.cjs 2>/dev/null || true',
    'cp -a /var/lib/campfire/guides/v2/. ' + backupDir + '/guides-v2/ 2>/dev/null || true',
    'cp -a /var/lib/campfire/private/v2/. ' + backupDir + '/private-v2/ 2>/dev/null || true',
    'mkdir -p /var/lib/campfire/guides/v2/books /var/lib/campfire/private/v2/books'
  ].join('\n'))

  try {
    // 2) 上传经过验证的生产后端、验收脚本与 v2 公开/私有书库（绝不触碰 v1 旧目录和 /etc/campfire 凭据）
    run('scp', [...sshArgs(true),
      path.join(prodRoot, 'server/core.js'),
      path.join(prodRoot, 'server/index.js'),
      path.join(prodRoot, 'server/mysql.js'),
      target + ':/opt/campfire/server/'
    ])
    run('scp', [...sshArgs(true),
      path.join(prodRoot, 'deploy/verify.cjs'),
      target + ':/opt/campfire/deploy/verify.cjs'
    ])
    for (const [id, info] of Object.entries(manifest.public.books)) {
      run('scp', [...sshArgs(true), path.join(prodRoot, 'static/books', id + '.' + info.rev + '.json'), target + ':/var/lib/campfire/guides/v2/books/'])
    }
    for (const [id, files] of Object.entries(manifest.public.maps || {})) {
      run('ssh', [...sshArgs(), target, 'mkdir -p /var/lib/campfire/guides/v2/maps/' + id])
      for (const name of Object.keys(files)) {
        run('scp', [...sshArgs(true), path.join(prodRoot, 'static/maps', id, name), target + ':/var/lib/campfire/guides/v2/maps/' + id + '/'])
      }
    }
    run('scp', [...sshArgs(true), path.join(prodRoot, 'static/catalog.json'), target + ':/var/lib/campfire/guides/v2/catalog.json'])

    for (const [id, info] of Object.entries(manifest.private.books)) {
      run('scp', [...sshArgs(true), path.join(prodRoot, 'static/private/books', id + '.' + info.rev + '.json'), target + ':/var/lib/campfire/private/v2/books/'])
    }
    for (const [id, files] of Object.entries(manifest.private.maps || {})) {
      run('ssh', [...sshArgs(), target, 'mkdir -p /var/lib/campfire/private/v2/maps/' + id])
      for (const name of Object.keys(files)) {
        run('scp', [...sshArgs(true), path.join(prodRoot, 'static/private/maps', id, name), target + ':/var/lib/campfire/private/v2/maps/' + id + '/'])
      }
    }
    run('scp', [...sshArgs(true), path.join(prodRoot, 'static/private/catalog.json'), target + ':/var/lib/campfire/private/v2/catalog.json'])

    // 3) 修正权限、逐文件核对 SHA-256、重建 API、等待 /ready 健康并执行 v1+v2 双重验收
    const checksumLines = [
      manifest.server['core.js'] + '  /opt/campfire/server/core.js',
      manifest.server['index.js'] + '  /opt/campfire/server/index.js',
      manifest.server['mysql.js'] + '  /opt/campfire/server/mysql.js',
      manifest.deploy['verify.cjs'] + '  /opt/campfire/deploy/verify.cjs',
      manifest.public.catalogSha256 + '  /var/lib/campfire/guides/v2/catalog.json',
      manifest.private.catalogSha256 + '  /var/lib/campfire/private/v2/catalog.json',
      ...Object.entries(manifest.public.books).map(([id, info]) => info.sha256 + '  /var/lib/campfire/guides/v2/books/' + id + '.' + info.rev + '.json'),
      ...Object.entries(manifest.private.books).map(([id, info]) => info.sha256 + '  /var/lib/campfire/private/v2/books/' + id + '.' + info.rev + '.json'),
      ...Object.entries(manifest.public.maps || {}).flatMap(([id, files]) => Object.entries(files).map(([name, h]) => h + '  /var/lib/campfire/guides/v2/maps/' + id + '/' + name)),
      ...Object.entries(manifest.private.maps || {}).flatMap(([id, files]) => Object.entries(files).map(([name, h]) => h + '  /var/lib/campfire/private/v2/maps/' + id + '/' + name))
    ]
    run('ssh', [...sshArgs(), target, 'tr -d "\\r" | bash -s'], [
      'set -euo pipefail',
      'chmod 644 /var/lib/campfire/guides/v2/catalog.json /var/lib/campfire/guides/v2/books/*.json',
      '[ -d /var/lib/campfire/guides/v2/maps ] && find /var/lib/campfire/guides/v2/maps -type d -exec chmod 755 {} + && find /var/lib/campfire/guides/v2/maps -type f -exec chmod 644 {} + || true',
      'chown -R root:lighthouse /var/lib/campfire/private/v2',
      'chmod 750 /var/lib/campfire/private/v2 /var/lib/campfire/private/v2/books',
      'chmod 640 /var/lib/campfire/private/v2/catalog.json /var/lib/campfire/private/v2/books/*.json',
      '[ -d /var/lib/campfire/private/v2/maps ] && find /var/lib/campfire/private/v2/maps -type d -exec chmod 750 {} + && find /var/lib/campfire/private/v2/maps -type f -exec chmod 640 {} + || true',
      'sha256sum -c <<\'EOF\'',
      ...checksumLines,
      'EOF',
      'cd /opt/campfire && docker compose -f deploy/compose.production.yaml up -d --build api',
      'for i in $(seq 1 25); do ST=$(docker inspect -f "{{.State.Health.Status}}" campfire-prod-api-1 2>/dev/null || echo starting); [ "$ST" = "healthy" ] && break; sleep 2; done',
      '[ "$(docker inspect -f "{{.State.Health.Status}}" campfire-prod-api-1)" = "healthy" ]',
      'curl -fsS http://127.0.0.1:3220/ready | grep -q \'"ok":true\'',
      'docker exec -i campfire-prod-api-1 node - < /opt/campfire/deploy/verify.cjs'
    ].join('\n'))
    console.log('部署、SHA-256 核验与 v1+v2 线上验收全部成功！本次回滚点：' + backupDir)
  } catch (err) {
    console.error('部署失败，正在自动回滚至 ' + backupDir + '：', err.message)
    run('ssh', [...sshArgs(), target, 'tr -d "\\r" | bash -s'], [
      'set -euo pipefail',
      'cp -a ' + backupDir + '/server/. /opt/campfire/server/',
      'cp -a ' + backupDir + '/deploy/verify.cjs /opt/campfire/deploy/verify.cjs 2>/dev/null || true',
      'cp -a ' + backupDir + '/guides-v2/. /var/lib/campfire/guides/v2/ 2>/dev/null || true',
      'cp -a ' + backupDir + '/private-v2/. /var/lib/campfire/private/v2/ 2>/dev/null || true',
      'chown -R root:lighthouse /var/lib/campfire/private/v2',
      'cd /opt/campfire && docker compose -f deploy/compose.production.yaml up -d --build api'
    ].join('\n'))
    throw err
  }
}

main()
