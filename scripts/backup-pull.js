'use strict'

// 异地备份拉取脚本：将服务器最新数据库备份与完整书库/配置打包拉回本机 backups/（已 gitignore，不含 /etc/campfire 凭据）。
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const prodRoot = path.resolve(__dirname, '..')
const host = process.env.CAMPFIRE_SSH_HOST
const user = process.env.CAMPFIRE_SSH_USER || 'root'
const port = process.env.CAMPFIRE_SSH_PORT || '22'
const key = process.env.CAMPFIRE_SSH_KEY || ''

if (!host) throw new Error('请设置环境变量 CAMPFIRE_SSH_HOST')
const sshArgs = ['-o', 'StrictHostKeyChecking=accept-new', '-p', port]
const scpArgs = ['-o', 'StrictHostKeyChecking=accept-new', '-P', port]
if (key) { sshArgs.push('-i', key); scpArgs.push('-i', key) }
const target = user + '@' + host
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const outDir = path.join(prodRoot, 'backups', stamp)
fs.mkdirSync(outDir, { recursive: true })

const remoteTar = '/tmp/campfire-offsite-' + stamp + '.tar.gz'
const prep = spawnSync('ssh', [...sshArgs, target, 'tr -d "\\r" | bash -s'], {
  input: [
    'set -euo pipefail',
    'LATEST_DB=$(ls -t /var/backups/campfire*/*.sql.gz /var/backups/campfire*.sql.gz 2>/dev/null | head -n 1 || true)',
    'tar -czf ' + remoteTar + ' /opt/campfire/server /opt/campfire/deploy /etc/nginx/conf.d/campfire.conf /var/lib/campfire/guides /var/lib/campfire/private ${LATEST_DB:-}',
    'ls -lh ' + remoteTar
  ].join('\n'),
  encoding: 'utf8',
  stdio: ['pipe', 'inherit', 'inherit']
})
if (prep.status !== 0) process.exit(prep.status)

const localTar = path.join(outDir, 'campfire-offsite-' + stamp + '.tar.gz')
const dl = spawnSync('scp', [...scpArgs, target + ':' + remoteTar, localTar], { stdio: 'inherit' })
spawnSync('ssh', [...sshArgs, target, 'rm -f ' + remoteTar], { stdio: 'inherit' })
if (dl.status !== 0) process.exit(dl.status)
console.log('异地备份已拉取至：' + localTar)
