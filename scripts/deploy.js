'use strict'

// 安全单向部署脚本：先通过本地发布门禁 -> 远端自动备份 -> 上传并校验摘要 -> 重建 API -> 线上验收；失败自动回滚。
// SSH 连接信息通过环境变量注入，严禁在脚本中硬编码密码。
// 用法：
//   $env:CAMPFIRE_SSH_HOST='<YOUR_SERVER_IP>'; $env:CAMPFIRE_SSH_USER='root'; $env:CAMPFIRE_SSH_KEY='~/.ssh/id_ed25519'
//   node scripts/deploy.js [--dry-run]
const fs = require('node:fs')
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
  const dryRun = process.argv.includes('--dry-run')
  const manifest = buildAll({ allowRemove: process.argv.includes('--allow-remove') })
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

  // 1) 远端先全量备份当前运行版本与 v2 书库
  run('ssh', [...sshArgs(), target, 'tr -d "\\r" | bash -s'], [
    'set -euo pipefail',
    'mkdir -m 700 -p ' + backupDir + '/server ' + backupDir + '/guides-v2 ' + backupDir + '/private-v2',
    'cp -a /opt/campfire/server/. ' + backupDir + '/server/',
    'cp -a /var/lib/campfire/guides/v2/. ' + backupDir + '/guides-v2/ 2>/dev/null || true',
    'cp -a /var/lib/campfire/private/v2/. ' + backupDir + '/private-v2/ 2>/dev/null || true',
    'mkdir -p /var/lib/campfire/guides/v2/books /var/lib/campfire/private/v2/books'
  ].join('\n'))

  try {
    // 2) 上传经过验证的生产后端与 v2 公开/私有书库（绝不触碰 v1 旧目录和 /etc/campfire 凭据）
    run('scp', [...sshArgs(true),
      path.join(prodRoot, 'server/core.js'),
      path.join(prodRoot, 'server/index.js'),
      path.join(prodRoot, 'server/mysql.js'),
      target + ':/opt/campfire/server/'
    ])
    for (const [id, info] of Object.entries(manifest.public.books)) {
      run('scp', [...sshArgs(true), path.join(prodRoot, 'static/books', id + '.' + info.rev + '.json'), target + ':/var/lib/campfire/guides/v2/books/'])
    }
    run('scp', [...sshArgs(true), path.join(prodRoot, 'static/catalog.json'), target + ':/var/lib/campfire/guides/v2/catalog.json'])

    for (const [id, info] of Object.entries(manifest.private.books)) {
      run('scp', [...sshArgs(true), path.join(prodRoot, 'static/private/books', id + '.' + info.rev + '.json'), target + ':/var/lib/campfire/private/v2/books/'])
    }
    run('scp', [...sshArgs(true), path.join(prodRoot, 'static/private/catalog.json'), target + ':/var/lib/campfire/private/v2/catalog.json'])

    // 3) 修正权限、校验 SHA-256、重建 API 并跑容器内验收
    run('ssh', [...sshArgs(), target, 'tr -d "\\r" | bash -s'], [
      'set -euo pipefail',
      'chmod 644 /var/lib/campfire/guides/v2/catalog.json /var/lib/campfire/guides/v2/books/*.json',
      'chown -R root:lighthouse /var/lib/campfire/private/v2',
      'chmod 750 /var/lib/campfire/private/v2 /var/lib/campfire/private/v2/books',
      'chmod 640 /var/lib/campfire/private/v2/catalog.json /var/lib/campfire/private/v2/books/*.json',
      'cd /opt/campfire && docker compose -f deploy/compose.production.yaml up -d --build api',
      'for i in $(seq 1 25); do ST=$(docker inspect -f "{{.State.Health.Status}}" campfire-prod-api-1 2>/dev/null || echo starting); [ "$ST" = "healthy" ] && break; sleep 2; done',
      '[ "$(docker inspect -f "{{.State.Health.Status}}" campfire-prod-api-1)" = "healthy" ]',
      'docker exec -i campfire-prod-api-1 node - < /opt/campfire/deploy/verify.cjs'
    ].join('\n'))
    console.log('部署与线上验收成功！本次回滚点：' + backupDir)
  } catch (err) {
    console.error('部署失败，正在自动回滚至 ' + backupDir + '：', err.message)
    run('ssh', [...sshArgs(), target, 'tr -d "\\r" | bash -s'], [
      'set -euo pipefail',
      'cp -a ' + backupDir + '/server/. /opt/campfire/server/',
      'cp -a ' + backupDir + '/guides-v2/. /var/lib/campfire/guides/v2/ 2>/dev/null || true',
      'cp -a ' + backupDir + '/private-v2/. /var/lib/campfire/private/v2/ 2>/dev/null || true',
      'chown -R root:lighthouse /var/lib/campfire/private/v2',
      'cd /opt/campfire && docker compose -f deploy/compose.production.yaml up -d --build api'
    ].join('\n'))
    throw err
  }
}

main()
