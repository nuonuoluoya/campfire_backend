# Campfire Backend

像素罗盘微信小程序的生产后端服务、部署配置、自动化门禁与回归测试。

## 目录结构
- `server/`：生产后端（`core.js`、`index.js`、`mysql.js`、`schema.sql`、`upgrade-history.sql`），包含微信会话交换、MySQL 事务历史版本（保留最近 10 份）、授权账号私有书库鉴权（支持 v1/v2）、`companion` 路线数据校验、`atId`/`highId`/`bookRev` v2 存档字段以及 `/ready` 就绪探针
- `deploy/`：`Dockerfile`、`compose.production.yaml`、`nginx.https.conf`（含 `/guides/` 与 `/guides/v2/` 双版本隔离）、容器内验收脚本 `verify.cjs`、MySQL 演练脚本 `mysql-check.cjs` 与每日存档备份脚本
- `tests/production-server.test.js`：针对真实生产后端的回归测试（独立运行，不依赖任何私有攻略文件）
- `scripts/`：
  - `node scripts/verify.js`：运行生产后端回归测试与部署配置检查（若本机存在 gitignored 的 `content/` 源稿目录，同步执行全量书库构建、编号锁校验与封面校验）
  - `node scripts/deploy.js [--dry-run]`：门禁校验 → 远端自动备份 → 上传并重建 API → 线上验收（失败自动回滚）
  - `node scripts/rollback.js [backup-dir]`：查看或回滚到指定历史备份点
  - `node scripts/backup-pull.js`：拉取线上数据库与书库备份至本机 `backups/`

## 隐私与安全边界
- 本仓库**不包含**任何私有攻略正文、封面 `art` 数据、服务器密码、数据库密码、微信 AppSecret、`JOURNEY_OWNER_PROFILE` 或用户存档（全部由 `.gitignore` 严格忽略，仅存于本机和服务器 `/etc/campfire/`）。
- 运行测试：`node --test tests/production-server.test.js`
