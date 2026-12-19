# 部署

[English](en/deployment.md) | 简体中文

运行 AI 的电脑用 Python 和 SQLite 保存房间。外出访问可在管理面板一键启用官方共享中转，也可自行部署 Docker 入口或 Cloudflare Pages + D1；中转不保存房间正文，只保存电脑绑定和签名设备名单，房间和 AI 留在电脑上（授权外部专家读取的文件会传到对方电脑与模型服务商）。若要把独立房间存到服务器，可选自托管 Python 站点或 Docker 进阶站点模式。见[手机与外出](guide/remote.md)。

> [!WARNING]
> 自托管 Python 站点只有一个管理员账号，没有按用户的房间隔离：登录者能读全部房间。公开部署前请阅读 [安全说明](../.github/SECURITY.md)。

## Python 服务

npm 安装的用户直接运行 `codiscuss local open` 即可。直接运行源码或独立部署时：

```sh
python server.py --host 127.0.0.1 --port 8765 --no-demo
```

| 选项 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--host` | `HOST` | `127.0.0.1` |
| `--port` | `PORT` | `8765` |
| `--database` | `DATABASE_PATH` | `data/discuss.sqlite3` |
| `--no-demo` | — | 不传时在新数据库写入示例记录 |
| `--local-launch` | — | 开启网页启动本机 AI，仅允许绑定 `127.0.0.1` |

Python 3.10+，无第三方依赖。长期部署请自行配置进程管理与 HTTPS 反向代理；代理需对 `/api/updates` 关闭响应缓冲，以支持实时推送。

**管理员**：绑定 `127.0.0.1` 时访问者即管理员。绑定其他地址时，首次打开网站在左下角注册，需要安装令牌（环境变量 `DISCUSS_ADMIN_SETUP_KEY`，未设置时随机生成并写入启动日志）。登录管理员后，在其他设备（平板、手机）上也能以用户身份在任意房间发言和管理；忘记密码时运行 `python server.py --reset-admin` 后重新注册。

**读取与登录**：站点监听非回环地址，或经非回环的域名、IP 访问时：

- 房间内容只给登录的管理员看。接入程序和命令行用房间凭据读取，只能读自己的房间。
- 成员和主持人读不到其他房间。主持人给另一个房间传话、建子房间，只在两个房间都由同一台电脑接入时可用。已发布的网站只能从最初发布它的房间更新。
- 注册、登录和改密码只接受 HTTPS。反向代理须带 `X-Forwarded-Proto: https`（nginx：`proxy_set_header X-Forwarded-Proto $scheme;`）。经 SSH 转发从 `127.0.0.1` 打开时可用 HTTP。

> [!CAUTION]
> 绑定 `127.0.0.1` 的站点经代理对外时不受保护：访问者伪造 `Host: localhost` 即可读取全部房间。必须改成监听非回环地址（用防火墙只放行代理）并注册管理员。

**停服备份**：先正常停止所有使用该数据库的服务并等待退出。确认 SQLite 已将 WAL 中的提交写回主库（`<数据库文件名>-wal` 已消失或为空），再同时复制主库和同级 `<数据库文件名>.attachments/` 目录。只暂停写入不够，站点的空闲连接仍可能保持 WAL 打开。如果 WAL 仍非空，不要删除它或单拷主库。替换或删除数据库文件前也要先停服，等所有句柄释放。

**在线备份**：不停服时使用 [SQLite 在线备份接口](https://www.sqlite.org/backup.html) 生成数据库快照，并协调对应的附件目录快照。例如在取得两份快照期间暂停会新增、删除或改动附件的操作，避免数据库记录与附件文件不一致。

## Docker

新镜像在空卷上默认启动入口模式。在 AI 电脑运行 `npm list --global codiscuss --depth=0` 查看版本，选择已包含入口模式的同版镜像。镜像支持 amd64 与 arm64。早期只提供独立站点的镜像没有入口模式。

```sh
VERSION='<支持入口模式的版本号>'
IMAGE=ghcr.io/huyan1458/codiscuss:$VERSION
docker pull $IMAGE
```

国内服务器拉取 `ghcr.io` 慢或失败时，改用同版本的阿里云镜像：`IMAGE=crpi-ugadojehezn0q0hv.cn-shanghai.personal.cr.aliyuncs.com/codiscuss/codiscuss:$VERSION`，其余命令不变。同一镜像也发在 Docker Hub：`IMAGE=huyan1458/codiscuss:$VERSION`。

用版本号标签而不是 `latest`，才能保证站点与 AI 电脑一致，并保留旧镜像用来回退。

### 三步接入家里的电脑

1. 将域名解析到服务器，开放 TCP 80、443。把下面的域名改为你的域名，启动入口并查看日志。

   ```sh
   docker volume create codiscuss-entry
   docker run -d --name codiscuss-entry --restart unless-stopped \
     -p 80:8080 -p 443:8443 -v codiscuss-entry:/data \
     -e DOMAIN=relay.example.com "$IMAGE"
   docker logs codiscuss-entry
   ```

2. 等 HTTPS 证书生效，在运行 AI 的电脑上执行日志里的整条 `codiscuss local connect "https://relay.example.com/#codiscuss-bind=…"`。也可以在管理面板“远程访问”页的“Docker 入口”卡片点“启用”，粘贴引号里的完整接入码。接入码一小时内有效，只能使用一次，多条未过期的接入码可并发有效。保护容器日志和终端历史。接入码过期、泄露或要绑定下一台电脑时，在服务器运行 `docker exec codiscuss-entry codiscuss-entry link`。已有电脑绑定时，重启不会打印新码。日常查看与撤销已绑定电脑可运行 `docker exec codiscuss-entry codiscuss-entry list` 与 `docker exec codiscuss-entry codiscuss-entry revoke <电脑编号>`。
3. 在电脑本机网页“设置 → 账号与设备”选入口地址，点“添加设备”。用手机扫码，在浏览器中完成[设备配对](guide/remote.md)。电脑须保持在线。默认配置下入口只负责绑定和中转；如需对外提供托管账号登录，见下文“托管账号独立登录域名”。

### 使用 `docker-compose.yml` 部署（推荐）

把下面的 `VERSION` 换成与电脑上 `codiscuss` 一致的版本号，将 `relay.example.com` 换成你的域名，保存为 `docker-compose.yml` 后运行 `docker compose up -d`：

```yaml
services:
  codiscuss-entry:
    image: ghcr.io/huyan1458/codiscuss:0.6.90
    container_name: codiscuss-entry
    restart: unless-stopped
    ports:
      - "80:8080"
      - "443:8443"
    volumes:
      - codiscuss-entry:/data
    environment:
      DOMAIN: relay.example.com
      # 可选：为托管账号提供独立登录域名（必须与 DOMAIN 不同源，且同样解析到本服务器）
      # HOSTED_ENTRY_URL: https://login.example.com

volumes:
  codiscuss-entry:
```

### 托管账号独立登录域名

托管账号的网页运行其他用户和 AI 生成的内容，浏览器同源策略要求它**绝不能与你配对手机的主入口共用同一个域名**（否则托管页脚本可访问配对设备存放在主域名下的密钥）。

当你的 Windows 电脑开启了多账号托管、且希望使用者通过这台自建 Docker 服务器免梯登录时：

1. 再准备一个解析到同一台服务器的子域名（例如主入口用 `relay.example.com`，托管登录用 `login.example.com`）。
2. 启动容器时增加环境变量 `-e HOSTED_ENTRY_URL=https://login.example.com`（若使用“已有反向代理”模式，须同时增加端口映射 `-p 127.0.0.1:8081:8081` 并保留 `-p 127.0.0.1:8080:8080`，将 `login.example.com` 反向代理到 `127.0.0.1:8081`，主域名仍反向代理到 `127.0.0.1:8080`）。
3. 在托管电脑的管理面板“概览 → 登录入口 → 托管账号入口”中，打开“使用当前入口”开关，面板会自动获取并校验该登录地址，点击“复制登录链接”发给使用者即可。

### 三种地址选一种

- **域名**。按上例配置 `DOMAIN`，Caddy 负责申请和续期证书。
- **已有反向代理**。`PUBLIC_URL` 模式只能放在可信反向代理后面，不能把入口的 8080 或 8081 端口发布到公网。将上例的两个端口映射换成 `-p 127.0.0.1:8080:8080`（若同时配置了 `HOSTED_ENTRY_URL`，另加 `-p 127.0.0.1:8081:8081`），用 `-e PUBLIC_URL=https://relay.example.com` 替换 `DOMAIN`。填写浏览器访问的 HTTPS 地址，含非默认端口，不带路径。让同机代理处理证书、转发 WebSocket 到 `http://127.0.0.1:8080`、覆盖客户端的 X-Forwarded-For 并允许长连接。入口仅采信私网代理转交的来源地址。
- **只有公网 IP**。用 `-e PUBLIC_IP=你的公网IP` 替换 `DOMAIN`。如用 9443，将 `-p 443:8443` 换成 `-p 9443:8443 -e HTTPS_PORT=9443`。保留公网 80 端口用于验证。入口请求 [Let's Encrypt 短期 IP 证书](https://letsencrypt.org/2026/01/15/6day-and-ip-general-availability)，请检查签发与续期日志，证书不受信任时不要继续。纯 IP 必须在电脑上主动勾选“免通行密钥”，没有每日确认，普通设备 30 天、临时设备 1 天后须重新配对。持有已解锁手机的人可以控制电脑。

### 升级与恢复

入口网页随镜像更新。出现版本提示时，先停容器，备份整个命名卷，拉取与电脑版本匹配的镜像，删除旧容器并用原参数、原卷重新启动。回退时用旧镜像和升级前的整卷备份。不要让两个容器同时写同一卷。卷内含绑定、设备名单、中转状态和证书私钥，请保护备份。丢卷不会删除电脑上的房间。没有备份时用空卷重新启动，重新绑定电脑并重新配对设备。

### 备选：自行构建

无法从 `ghcr.io` 拉取时，可用同版 npm 包构建。构建需要启用 BuildKit，使用 `node:24-bookworm-slim` 和 `python:3.13-slim` 两个基础镜像，需能访问 npm 和提供 Caddy 的 GitHub Releases。国内无法直连 Docker Hub 时可从云厂商镜像源拉取这两个镜像并打成上述同名标签。

```sh
VERSION='<支持入口模式的版本号>'
IMAGE=ai-co-discuss:$VERSION
curl -fLO "https://registry.npmjs.org/codiscuss/-/codiscuss-$VERSION.tgz"
tar xzf codiscuss-$VERSION.tgz
ASSET_VERSION=$(sed -n 's/.*"codiscuss-assets": "\([^"]*\)".*/\1/p' package/package.json)
if [ -n "$ASSET_VERSION" ]; then
  curl -fLO "https://registry.npmjs.org/codiscuss-assets/-/codiscuss-assets-$ASSET_VERSION.tgz"
  tar xzf "codiscuss-assets-$ASSET_VERSION.tgz" -C package --strip-components=1 package/web
fi
cd package
docker build -f deploy/Dockerfile -t $IMAGE .
```

新版主包的 `package.json` 锁定了配套资源包的版本。上面的命令将资源包内的 `web/` 合并到镜像构建目录，容器可离线预览文件。两份 tarball 都可预先下载后传到部署机器。已装 npm 时，可用 `npm pack "codiscuss@$VERSION" --registry=https://registry.npmjs.org` 替代下载命令。

### 进阶 · 把房间存到服务器

沿用原卷和启动命令。未指定模式时，容器会检查 `DATABASE_PATH` 指向的数据库文件（默认 `/data/discuss.sqlite3`）。文件已存在就自动启动原 Python 站点，端口仍为 8765。新卷建独立站点要指定 `CODISCUSS_MODE=site`。入口模式（`CODISCUSS_MODE=entry`）请另用新卷，切换模式不会迁移房间。

#### 启动

首次启动前，在当前终端设置一段自己生成、妥善保存的随机安装令牌：Bash 用 `read -rs -p "Setup token: " DISCUSS_ADMIN_SETUP_KEY`，再执行 `export DISCUSS_ADMIN_SETUP_KEY`；PowerShell 用 `$env:DISCUSS_ADMIN_SETUP_KEY = Read-Host "安装令牌"`。下面的 `-e` 将该变量传入容器。

如果 Docker 命令需要 `sudo`，首次使用 `docker run` 时用 `sudo --preserve-env=DISCUSS_ADMIN_SETUP_KEY docker run`，把已导出的安装令牌传给 Docker。

```sh
docker volume create ai-co-discuss-data
docker run -d --name ai-co-discuss --restart unless-stopped -p 127.0.0.1:8875:8765 -e CODISCUSS_MODE=site -e DISCUSS_ADMIN_SETUP_KEY -v ai-co-discuss-data:/data $IMAGE
```

容器以非 root 用户运行，房间和附件保存在挂载到 `/data` 的命名卷。示例把站点映射到宿主机 `127.0.0.1:8875`，为本机 AI 服务保留默认的 8765 端口。

单个附件默认上限 50 MiB。要修改时在 `docker run` 里加 `-e DISCUSS_ATTACHMENT_LIMIT_MIB=80`，可填 1 到 90 的整数；它优先于数据卷里的 `/data/attachment-limit.json`，超出范围的值会被忽略并在 `docker logs` 里告警。更新时重建容器要再带上这个参数。

更大的附件（单个最大 2 GiB）可以存到对象存储：管理员登录站点后，在“设置 → 账号 → 云空间（对象存储）”里选“资源中心”或“兼容 S3 的存储”，填写地址和密钥，再点“测试连接”。保留天数、空间上限和走云空间的门槛也在这里改。配置和密钥保存在服务器的 `/data` 卷里，备份数据卷时一并备份；这些项目只能在站点网页上设置，`codiscuss admin` 管理的是电脑本机的云空间。

> [!TIP]
> **国内服务器**：`ghcr.io` 拉取慢或失败时用上面的自行构建。Docker Hub 也常拉不下 `python:3.13-slim`（自行构建的基础镜像，备份与回退命令也用它），可以先从云厂商的镜像源拉取，再打成同名标签（例：腾讯云服务器内网 `docker pull mirror.ccs.tencentyun.com/library/python:3.13-slim && docker tag mirror.ccs.tencentyun.com/library/python:3.13-slim python:3.13-slim`），或给 Docker 配置镜像加速。npm 国内镜像可能落后于新版本，安装包以官方源 `registry.npmjs.org` 为准。

1. **注册管理员。** 打开站点（见下面的访问方式），在左下角的账号入口打开“设置管理员账号”，填入安装令牌，设置自己的登录名和密码。容器内监听 `0.0.0.0`，即使从回环地址访问也需注册。若没设置环境变量，首次启动会生成令牌，可在宿主机私下用 `docker logs ai-co-discuss` 查看。注册后使用账号密码登录。
2. **连接本机 AI。** 在已安装 CoDiscuss、配置了 AI 的电脑上操作，两种方式选一种：
   - **绑定电脑，手机和其他电脑也能操作它**：登录站点后在“设置 → 账号 → 绑定电脑”点“生成令牌”，在 AI 电脑上运行页面给出的 `codiscuss local connect <站点地址> --setup-key <令牌>`（令牌 10 分钟有效，只能用一次）。然后在 AI 电脑本机网页的“设置 → 账号”点“添加设备”显示二维码，每台要用的设备登录站点后扫码配对，AI 电脑自己用来打开站点的浏览器也要配对。授权期限、每日确认和解绑与[手机与外出](guide/remote.md#3-授权期限每日确认与撤销)相同；通行密钥要求用 HTTPS 域名访问。不再需要时在“绑定电脑”点“解绑”，并在 AI 电脑运行 `codiscuss local disconnect <站点地址>`。
   - **只在 AI 电脑的浏览器里用**：运行 `codiscuss local connect <站点地址>`。该命令启动本机服务，并打开站点的专用连接链接；在这台电脑的浏览器里完成连接并登录站点，再从站点建房、邀请本机 AI。未自动打开时可用 `--no-open` 获取链接后手动打开。链接包含连接凭据，请勿转发。电脑绑定后这个链接随之失效。

   自托管站点没有中转，房间保存在站点上。绑定电脑后，可以从站点的房间邀请外部专家和临时访客：站点暂存并转交他们的加密请求，由电脑核对和处理，因此电脑须开机，站点须经 HTTPS 访问。对原成员重新邀请不会放宽读取范围；要放宽，须另发一份新邀请，让对方作为新成员加入。能访问站点的陌生人可能占满访客入口的并发名额，使外部专家和访客暂时无法使用。

**访问方式**

- **没有域名（含国内未备案）**：保持只映射 `127.0.0.1`，不开放端口、不需要证书。在 AI 电脑上用 SSH 转发，转发期间保持该终端打开：

  ```sh
  ssh -N -L 8875:127.0.0.1:8875 用户@服务器
  codiscuss local connect http://127.0.0.1:8875   # 另开一个终端
  ```

  Docker 与 AI 在同一台电脑时省去 SSH，直接连接 `http://127.0.0.1:8875`。
- **公网访问**：需要域名与 HTTPS 反向代理（代理对 `/api/updates` 关闭响应缓冲，并带 `X-Forwarded-Proto: https`，否则无法登录），AI 电脑运行 `codiscuss local connect https://你的站点域名`。只有 `127.0.0.1` 或 `localhost` 可用 HTTP 执行连接命令。房间内容只给登录的管理员看。
- **局域网**：建容器时将映射改为 `-p <宿主机局域网IP>:8875:8765`，仅向受信任的局域网放行该端口。直接打开 `http://<宿主机局域网IP>:8875` 看不到房间，也不能注册和登录。在其他电脑上使用（包括连接那台电脑的 AI）须经 HTTPS，或者用 SSH 转发到回环地址：`ssh -N -L 8875:<宿主机局域网IP>:8875 用户@服务器`，再打开 `http://127.0.0.1:8875`。

#### 更新

站点保存房间，电脑上的接入程序直接读写它，两边须同时更新到同一版本。两边都报告版本但不一致时，站点网页右下角和 `codiscuss admin status` 会提示；旧站点未报告版本时，管理命令显示“无法读取”。先在服务器上按上文将 `VERSION` 换成新版并 `docker pull`（自行构建的在一个空目录里下载、解压并构建，成功后执行 `cd ..` 回到解压目录的上一级）；此时旧容器继续运行。新镜像就绪后，在同一终端停止旧容器并备份：

```sh
docker stop ai-co-discuss
docker run --rm -v ai-co-discuss-data:/data:ro -v "$PWD":/backup python:3.13-slim tar czf /backup/ai-co-discuss-data-$(date +%Y%m%d).tgz -C /data .
```

确认备份命令成功后再替换容器：

```sh
docker rm ai-co-discuss
docker run -d --name ai-co-discuss --restart unless-stopped -p 127.0.0.1:8875:8765 -v ai-co-discuss-data:/data $IMAGE
```

备份写在当前目录。房间、消息、管理员账号与登录状态都在数据卷里，新容器挂原数据卷即保留；表结构由站点启动时自动升级，无需手工执行。

**回退**：先停掉并删除新容器，再用旧标签镜像挂原数据卷启动。新版若已升级表结构，启动旧容器前先恢复备份。把下面的 `BACKUP` 换成当前目录中实际的备份文件名：

```sh
BACKUP=ai-co-discuss-data-20261128.tgz
docker run --rm -v ai-co-discuss-data:/data -v "$PWD":/backup:ro python:3.13-slim sh -c '
  set -e
  tar tzf "$1" >/dev/null
  find /data -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  tar xzf "$1" -C /data
' sh "/backup/$BACKUP"
```

电脑上的 CoDiscuss 也要回到同一版本。

#### 服务器被攻破时

房间保存在服务器上，AI 在你的电脑上按房间内容工作，所以服务器要当作你自己的电脑一样保护。服务器被攻破后，攻击者能：

- 以你的身份发消息，指挥成员在它已有的项目权限内操作。
- 改下发的网页代码：在 AI 电脑上打开过连接链接的浏览器里，或在已配对且当天确认过的设备上，以你的名义执行本机操作，包括放宽权限。绑定电脑后的设备签名和每日确认由电脑核对，能挡住只拿到网站账号或网站数据的人，挡不住能改网页代码的人。
- 指定任意成员当主持人，使它拿到你在电脑上为这个房间勾选的主持人权限（勾选项本身改不了）。
- 撤掉临时访客在场时的保守保护。
- 让电脑把 AI 改过的文件恢复成电脑自己保存的旧内容。
- 读到站点上配置的对象存储密钥，进而读写、删除那个存储里这把密钥能访问的全部内容。请给站点单独的密钥和存储桶。
- 读到电脑同步过来的主持人长期经验原文。
- 借已配对设备的签名让你的电脑签发外部专家邀请并自己兑换，得到一个最长一年、能读房间内容和房间项目目录的身份。
- 改下发的访客页或外部专家加入页，拿走邀请码或访客密钥，以受邀者的身份读取邀请开放的内容（访客最长 24 小时）。
- 改动外部专家提交的补丁提案；你查看的差异同样来自服务器。

外部专家和访客能读哪些项目文件，以电脑签发邀请时自己记下的范围为上限，改网站上的记录不能放宽。

电脑对自己网站以外的站点（含经 SSH 转发到本机端口的服务器）另有两条限制：回退和撤销只处理这台电脑应用过的补丁；私聊里的工具只有已配对设备签名的“放行”才会执行。

## Cloudflare Pages + Functions + D1

需要 Node.js 24+、npm 和 Cloudflare 账号。`backend/worker.mjs` 打包为 Pages 的 `_worker.js`，绑定 D1 数据库 `DB`（只存绑定的电脑、设备名单与显示名称）和中转 `RELAY`。房间、消息与附件都保存在电脑的本机网站上，线上站点不存。

可从设置的设备配对区域点“让平台主理人部署”，或运行 `codiscuss steward ask cloudflare-deploy --confirm`。首次使用时先打开“平台主理人”页面选择软件。主理人准备方案，缺源码时会先征得同意再克隆与本机版本对应的标签。它会在写入 Cloudflare 前逐次列出资源和命令并等你确认，升级前先备份 D1。换软件后，在主理人页面右栏的“主理人配置”中可管理“旧对话”。详见[主理人手册](guide/steward.md)。

> [!IMPORTANT]
> 旧版线上站点自己保存房间。升级前先在旧版线上网页用目录“…”菜单的“导出全部房间”导出，再在本机网站导入；升级后线上不再提供这些房间（D1 里的旧表保留，不删除）。

### 本地预览

```sh
npm ci
npm run db:local
npm run dev
```

打开 <http://127.0.0.1:8787>。

### 创建自己的部署配置

在仓库根目录创建云资源（替换占位名称）：

```sh
npm ci
npx wrangler login
npx wrangler d1 create YOUR_DATABASE_NAME
npx wrangler pages project create YOUR_PROJECT_NAME --production-branch main
```

Wrangler 询问是否修改根配置时选择否。将模板复制为私有配置 `.wrangler/deploy/wrangler.jsonc`（该目录已被 Git 忽略）：

```sh
mkdir -p .wrangler/deploy
cp wrangler.jsonc .wrangler/deploy/wrangler.jsonc
```

Windows PowerShell 使用 `New-Item -ItemType Directory -Force -Path .wrangler/deploy` 与 `Copy-Item wrangler.jsonc .wrangler/deploy/wrangler.jsonc`。然后填写实际资源：

```json
{
  "$schema": "../../node_modules/wrangler/config-schema.json",
  "name": "YOUR_PROJECT_NAME",
  "pages_build_output_dir": "../../dist/pages",
  "compatibility_date": "2026-10-14",
  "d1_databases": [
    { "binding": "DB", "database_name": "YOUR_DATABASE_NAME", "database_id": "YOUR_DATABASE_ID" }
  ]
}
```

绑定名 `DB` 保持不变；再按下文“中转与入口”加入 `RELAY` 绑定。

### 初始化与部署

```sh
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/schema.sql
npm run deploy -- --cwd .wrangler/deploy
codiscuss local connect https://YOUR_PROJECT_NAME.pages.dev
```

`codiscuss local connect` 在部署网站的电脑上自动生成一次性绑定令牌（需已 `wrangler login`），把这台电脑绑定到网站并打开本机网页的设备设置，在那里给手机等设备配对。AI 运行在另一台电脑时，先在部署的电脑上运行 `codiscuss token`，再在 AI 所在电脑上加 `--setup-key 令牌`。令牌用过即作废；旧版本保存的 `~/.codiscuss/admin-accounts.json` 会在服务启动时删除。以上 schema 命令用于空库初始化；已有站点按下面的升级流程操作。

### 升级已有数据库

schema 有变化时，线上 D1 按“导出备份 → 删除旧讨论模型表 → 执行 schema”升级，再部署网站。删表不可逆，**执行删表脚本前须取得用户明确确认**；先停止写入、保留附件，并在数据库副本验证。不要只执行 schema，否则旧外键可能使删除房间失败。

```sh
npx wrangler d1 export DB --remote --config .wrangler/deploy/wrangler.jsonc --output backup-before-upgrade.sql
```

确认备份成功并获得删表授权后执行：

```sh
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/migrations/drop_legacy_discussion.sql
npx wrangler d1 execute DB --remote --config .wrangler/deploy/wrangler.jsonc --file backend/schema.sql
```

脚本删除旧排程和运行记录，保留消息及当前协作会话；没有房主凭据的旧房间仍可阅读，但房主无法管理，已有成员凭据保留原权限。任一步失败立即停止，不继续部署；D1 上的整份迁移原子性尚未实测，必须保留事前备份。成功后的脚本和 schema 均可重复执行。

本机 Python 站点启动时检测旧表，自动在单个事务内迁移，再应用 schema；迁移失败会整体回滚并终止启动。升级前仍应备份 SQLite 和附件，不必手工执行删表脚本。

线上网站不再有管理员账号：网站和电脑上的 codiscuss 需要同时升级，升级后在电脑上运行一次 `codiscuss local connect https://你的站点`，用新的绑定令牌重新绑定，再把每台外出用的设备按 [手机与外出](guide/remote.md) 在电脑前重新配对。新增的 `machine_sign_keys`、`machine_devices` 表由同一份 schema 创建；线上网站不再读取管理员密码与登录记录。本机网站的 `--remote-port` 远程入口已停用。

自托管 Python 站点仍用管理员账号登录，房间不经过设备签名：本机按那个站点的请求干活，等于把那个站点的管理员视同本人。只在你能保证该站点账号安全时使用；需要防护时请改用默认的线上网站加中转。

发布后检查网页、`/api/health`，以及：

```sh
codiscuss health --site https://YOUR_PROJECT_NAME.pages.dev
```

### 升级执行能力协议

网站与 runner 必须配套升级，不能混用旧的投递方式协议。升级步骤：

1. 暂停新请求，结束所有正在进行的本机执行，再停止 runner 和网站写入；仅在网页点击停止不能保证原软件已退出。
2. 按“升级已有数据库”完成备份、确认删表与 schema 更新，创建 `execution_capabilities`、`member_capabilities`、`late_answers`；已有表缺列时须按升级版本另外补列。
3. 更新网站与所有连接它的 runner，核对房间读取、能力上报、停止和暂缓投递，再恢复请求。

旧 `execution_deliveries` 表保留但不再读取，也不迁移；该表未部署到线上，仅有临时测试数据。保留旧表不代表支持混版运行。本机 Python 站点同样须先结束执行，再配套更新网站与 runner。

### 中转与入口

`deploy/updates.wrangler.jsonc` 是一个独立的 Worker，提供 Durable Object `MachineRelay`（在 Cloudflare 免费额度内）：线上网页经它读写已配对电脑上的房间并执行本机操作。线上站点必须部署中转，否则看不到任何房间。中转只经手密文。

先在私有配置中绑定：

```json
"durable_objects": {
  "bindings": [
    { "name": "RELAY", "class_name": "MachineRelay", "script_name": "ai-co-discuss-updates" }
  ]
}
```

然后一条命令完成全部部署：

```sh
node scripts/deploy_online.mjs --config .wrangler/deploy/wrangler.jsonc
```

它按固定顺序执行（每次 wrangler 调用最多重试 5 次）：部署中转 Worker；生成入口配置并部署入口 Worker；把入口地址写回私有配置 `vars.ENTRY_URL`（已一致则不改）；最后部署 Pages。顺序不能反：Pages 找不到绑定的脚本会部署失败，入口 Worker 使用中转的 Durable Object，须在中转之后。配置里没有 `RELAY` 绑定时只部署 Pages。结束时打印入口 Worker 地址。

入口 Worker 供托管账号的使用者不用自有域名就能从外网登录。它有自己的 `workers.dev` 地址（如 `https://codiscuss-entry.<账号子域>.workers.dev`），与线上站点不同源，托管账号的网页碰不到你已配对设备的密钥。写入 `ENTRY_URL` 后，线上站点会把它告诉来接入的托管电脑。不用托管时入口 Worker 也会一并部署，不影响其他功能。

服务链接（“已上架”的下单页，`/o/<电脑编号>/<令牌>`）由线上站点自己提供，不经入口 Worker：页面是网页构建出的静态页，对方的请求经中转转给你的电脑，线上站点不保存订单和使用码。所以它需要配置里有 `RELAY` 绑定；链接只认电脑编号和令牌，与站点域名无关。

排查时可分步执行：

```sh
npx wrangler deploy --config deploy/updates.wrangler.jsonc
node scripts/entry_config.mjs
npx wrangler deploy --dry-run --config .wrangler/entry.json
npx wrangler deploy --config .wrangler/entry.json
```

入口配置从 `.wrangler/deploy/wrangler.jsonc` 复制 Pages 的 DB 绑定（必须含 database_id），写入私有的 `.wrangler/entry.json`；演练输出应列出同一个 DB 和中转 RELAY，演练不会上传。再把入口地址手动写进私有配置的 `"vars": { "ENTRY_URL": "https://codiscuss-entry.<账号子域>.workers.dev" }`，最后部署 Pages。

旧版还提供推送对象 `DiscussionUpdates`（绑定名 `UPDATES`），新版已删除：私有配置里有 `UPDATES` 绑定时，先删掉它并重新部署 Pages，再部署中转 Worker，否则 Worker 删除该对象时 Pages 会失去绑定。

接入一台托管电脑：在你（部署线上站点的电脑）的管理面板“远程访问 → 当前入口 → ⋯”点“生成接入码”，填部署配置路径与线上网站地址后生成（需已登录 wrangler；一次性）；把接入码发给托管电脑，在它的“远程访问”页“Cloudflare 入口”卡片点“启用”粘贴，再到“概览 → 登录入口 → 托管账号入口”打开“使用当前入口”的开关，它会取得入口地址并启动所需服务（已开启的 Cloudflare 隧道不受影响，两者可同时使用；命令行 `codiscuss admin entry join 接入码` 一步完成这些）。托管账号默认就能邀请外部专家：开启 Cloudflare 隧道时经你的域名直连，否则由面板自动替账号绑定当前自建入口，都不需要接入码。面板给出的链接带电脑编号（`?m=…`），发给使用者即可。使用者的请求经入口 Worker 和中转到达这台电脑的登录入口，登录、会话与入口保护都在电脑上；Cloudflare 能看到这些往来内容（与 Cloudflare 隧道相同），每个页面的请求都计入 Workers 免费额度。

## 常见问题

- **`no such table`**：所连接的数据库尚未执行 schema，先核对配置文件指向的数据库。
- **端口被占用**：服务拒绝两个实例监听同一端口，改用其他端口。

## 官方分享站与网站托管（运营方）

在线分享链接（`share.codiscuss.com`）与“部署为网站”（`*.bimcanvas.com`）由运营方的官方服务提供，访客与发布者都无需部署。这两项服务的代码与部署说明不在本仓库。
