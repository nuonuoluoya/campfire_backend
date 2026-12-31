#!/usr/bin/env bash
# 只备份业务存档，排除登录会话、微信凭证和攻略原文。
set -euo pipefail
umask 077
base=/var/backups/campfire/journey-daily
install -d -m 0700 "$base"
cd "$base"
exec 9>.backup.lock
flock -n 9
day=$(date +%F)
dest="journey-$day.sql.gz"
tmp=$(mktemp ".snapshot-XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
docker exec campfire-prod-mysql-1 sh -ec '
  MYSQL_PWD="$MYSQL_PASSWORD" exec mysqldump -u"$MYSQL_USER" --single-transaction --no-tablespaces \
    --set-gtid-purged=OFF --skip-lock-tables --skip-triggers --quick --default-character-set=utf8mb4 \
    "$MYSQL_DATABASE" journey_saves journey_save_history
' | gzip -c > "$tmp"
gzip -t "$tmp"
test "$(gzip -dc "$tmp" | grep -c '^CREATE TABLE ')" -eq 2
mv -f -- "$tmp" "$dest"
# 仅清理本脚本同名的日备份。失败的备份不参与轮换。
shopt -s nullglob
export LC_ALL=C
files=(journey-????-??-??.sql.gz)
for (( i=0; i < ${#files[@]}-7; i++ )); do
  if [[ ${files[i]} =~ ^journey-[0-9]{4}-[0-9]{2}-[0-9]{2}\.sql\.gz$ ]]; then
    rm -f -- "${files[i]}"
  fi
done
printf 'journey backup verified %s bytes=%s\n' "$day" "$(stat -c %s "$dest")"
df -hP "$base" | tail -n 1
