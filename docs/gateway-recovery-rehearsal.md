# 备份与恢复演练

在隔离环境使用只读快照验证升级。分别核对书籍读取、授权、进度、书签、角色配音和配置解密。旧版本可能无法读取新字段，回退前请保存升级后的数据。

## 上线前取快照

在部署主机运行以下命令。单独保管环境配置和备份，避免将其写入 Git。

```bash
set -euo pipefail
umask 077
cd /srv/private-bookshelf
data=$(docker inspect private-bookshelf-api --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}')
test -n "$data"
test -f "$data/bookshelf.db"
out=$(mktemp -d "$PWD/backups/pre-upgrade-$(date -u +%Y%m%dT%H%M%SZ).XXXXXXXX")
docker run --rm --pull never --network none --read-only --tmpfs /tmp:mode=1777 \
  --mount "type=bind,src=$data,dst=/data,readonly" \
  --mount "type=bind,src=$PWD/server,dst=/tool,readonly" \
  --mount "type=bind,src=$out,dst=/backup" \
  --entrypoint sh node:24-alpine \
  -c 'umask 077; exec node --disable-warning=ExperimentalWarning /tool/scripts/backup.mjs /data/bookshelf.db /backup'
```

在新的空目录中按照[部署说明](deployment.md)恢复数据库与文件。核对清单和书籍权限后再切换服务。
