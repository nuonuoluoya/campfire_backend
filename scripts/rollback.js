'use strict'

// 手动回滚脚本：列出或回滚到 /var/lib/campfire/backup-release-* 备份点。
const { spawnSync } = require('node:child_process')
const host = process.env.CAMPFIRE_SSH_HOST
const user = process.env.CAMPFIRE_SSH_USER || 'root'
const port = process.env.CAMPFIRE_SSH_PORT || '22'
const key = process.env.CAMPFIRE_SSH_KEY || ''

if (!host) throw new Error('请设置环境变量 CAMPFIRE_SSH_HOST')
const args = ['-o', 'StrictHostKeyChecking=accept-new', '-p', port]
if (key) args.push('-i', key)
const target = user + '@' + host
const backupName = process.argv[2]

if (!backupName) {
  spawnSync('ssh', [...args, target, 'ls -dt /var/lib/campfire/backup-* 2>/dev/null || echo 暂无备份点'], { stdio: 'inherit' })
  console.log('用法：node scripts/rollback.js <backup-dir-name>')
  process.exit(0)
}
if (!/^backup-[a-zA-Z0-9_-]+$/.test(backupName)) throw new Error('非法备份目录名')
const dir = '/var/lib/campfire/' + backupName
const res = spawnSync('ssh', [...args, target, 'tr -d "\\r" | bash -s'], {
  input: [
    'set -euo pipefail',
    '[ -d ' + dir + '/server ]',
    'cp -a ' + dir + '/server/. /opt/campfire/server/',
    '[ -d ' + dir + '/guides-v2 ] && cp -a ' + dir + '/guides-v2/. /var/lib/campfire/guides/v2/ || true',
    '[ -d ' + dir + '/private-v2 ] && cp -a ' + dir + '/private-v2/. /var/lib/campfire/private/v2/ && chown -R root:lighthouse /var/lib/campfire/private/v2 || true',
    'cd /opt/campfire && docker compose -f deploy/compose.production.yaml up -d --build api',
    'docker exec -i campfire-prod-api-1 node - < /opt/campfire/deploy/verify.cjs'
  ].join('\n'),
  encoding: 'utf8',
  stdio: ['pipe', 'inherit', 'inherit']
})
if (res.status !== 0) process.exit(res.status)
console.log('已回滚至 ' + dir)
