# Docker 可选浏览器模式

**普通 Docker 部署请先读 [托管模式](docker.md)。** 本页只适用于主动选择 `{"engine":"browser"}` 的场景，例如继续使用旧版浏览器资料。以下自建镜像通过 `GGGATEWAY_ENGINE=browser` 启用此模式。插件选项中的 `engine` 优先级更高。

插件从 0.3.0 起支持 Debian 的 `chromium-headless-shell`。镜像会安装无头浏览器及依赖，并把插件放在 `/opt/magpie-gg-gateway`。无需桌面、VNC、Playwright、Puppeteer 或额外的调试端口。插件仍会在容器里打开 AI Studio 网页。

## 已有 Magpie 服务

以下以 Linux、Docker Compose v2、服务名 `magpie`、原文件 `compose.yaml` 为例。请在**原 Compose 项目目录**操作。如果原来使用 `docker-compose.yml`，更改 `BASE`。若服务名不同，请同步修改 [叠加配置](../docker/compose.browser.yaml) 的服务名和命令中的 `magpie`。原来的项目名和其他 Compose 文件也要继续沿用。

### 1. 核对镜像和数据卷

```sh
BASE=compose.yaml
docker compose -f "$BASE" config --services
CID=$(docker compose -f "$BASE" ps -q magpie)
docker inspect "$CID" --format '{{.Config.Image}} {{range .Mounts}}{{.Destination}}={{.Source}} {{end}}'
docker exec "$CID" cat /etc/os-release
```

适用范围为 [Magpie 官方镜像](https://usemagpie.ai/docs/docker) 的 Debian 13 版本。先确认 `/config` 指向你现有的持久卷或绑定目录，并备份该卷。没有持久化挂载时，请先做好数据迁移再重建。不要执行 `docker compose down -v`。

### 2. 添加浏览器并重建这一个服务

```sh
git clone --depth 1 https://github.com/nichijoux/magpie-gg-gateway.git
OVERLAY=magpie-gg-gateway/docker/compose.browser.yaml

# 默认基于 ghcr.io/yetone/magpie:latest。原服务使用固定版本时，请显式指定原镜像。
# export MAGPIE_IMAGE=ghcr.io/yetone/magpie:你的版本号

docker compose -f "$BASE" -f "$OVERLAY" config --quiet
docker compose -f "$BASE" -f "$OVERLAY" up -d --build --no-deps magpie
docker compose -f "$BASE" -f "$OVERLAY" exec -T magpie node /opt/magpie-gg-gateway/docker/check.mjs
```

成功时最后一行显示 `OK  isolated Chromium context, private pipe and page rendering`。自检在容器中启动无头浏览器，创建隔离上下文并渲染内置测试页。它不读取账号，不访问 Google，不消耗模型额度。

叠加文件保留原服务的端口、环境、启动命令和数据卷，设置自建镜像、`init`、512 MiB 共享内存上限及浏览器沙箱规则。若已有自定义 `build`、`security_opt`、镜像自动更新或其他自行维护的加固配置，先核对合并结果。已有 seccomp 策略时请由管理员审查规则并合并为一份。

**后续启动也要带上这份叠加文件**，否则 Compose 可能切回原镜像。可将两个 `-f` 参数保留在原部署命令里，或在 Linux 项目的 `.env` 中按原有顺序设置 `COMPOSE_FILE=compose.yaml:magpie-gg-gateway/docker/compose.browser.yaml`。如果已有其他配置文件，不要覆盖它们。

### 3. 启用插件

- **已安装这个 GitHub 插件**。在 Magpie 的插件页更新 `nichijoux/magpie-gg-gateway` 到 0.4.0 或更新版本。仅重建镜像不会升级 `/config` 里原先注册的 GitHub 插件。保持一个启用的 `gggateway` 供应商即可。
- **从未安装，或已停用旧入口并准备使用镜像内的版本**。执行以下命令。首次加载时 Magpie 可能需要联网下载 Bun。

```sh
docker compose -f "$BASE" -f "$OVERLAY" exec magpie magpie plugin add /opt/magpie-gg-gateway
```

在 Magpie Web 界面选择 **供应商 → 添加供应商 → 来自插件 → Google AI Studio · GG**。无桌面环境会直接显示遮蔽输入框。粘贴**自己的完整 Google Cookie JSON**，点“下一步”。也可以用“从文件导入账号”。不要把 Cookie 放在 Dockerfile、Compose 环境变量或命令行参数里。

从 0.2.x 升级后，已有账号保留原浏览器资料。需要启用进程复用时，用新版重新粘贴 JSON。若首次访问需要同意条款、验证身份或完成初始设置，请先在自己的桌面浏览器上完成，再导入新会话。

```sh
docker compose -f "$BASE" -f "$OVERLAY" exec magpie magpie accounts gggateway
docker compose -f "$BASE" -f "$OVERLAY" exec magpie magpie provider refresh gggateway
```

选择刷出的 `gggateway/pg-…` 模型即可。需要验证生成时再执行 `magpie provider test gggateway`，这会实际向 Google 提交请求。

### 更新和回滚

更新本地检出的插件后，重建镜像以更新镜像内的代码和浏览器。使用 GitHub 注册的插件还要在 Magpie 内更新。为获取最新系统安全修复，可定期执行 `docker compose -f "$BASE" -f "$OVERLAY" build --pull --no-cache magpie` 后再用相同的两个 `-f` 启动。构建阶段需要访问 GHCR 和 Debian 仓库。

回滚到原镜像前，如果启用的是 `/opt/magpie-gg-gateway` 本地入口，请先在插件页停用该入口。然后仅使用原 Compose 文件执行 `docker compose -f "$BASE" up -d --no-deps magpie`，保持相同的项目名和 `/config` 卷。如需还原升级前的账号记录，请使用自己的备份。

## 全新安装

已有服务请使用上面的叠加配置。下面的独立示例会创建一个新的 Compose 项目和数据卷，默认只向宿主机回环地址映射 3425、3430。

```sh
git clone --depth 1 https://github.com/nichijoux/magpie-gg-gateway.git
cd magpie-gg-gateway/docker
docker compose -p magpie-gg up -d --build
docker compose -p magpie-gg exec -T magpie node /opt/magpie-gg-gateway/docker/check.mjs
docker compose -p magpie-gg exec magpie magpie plugin add /opt/magpie-gg-gateway
```

按 [Magpie 的 Web 访问说明](https://usemagpie.ai/docs/docker) 使用管理链接，远程访问建议用 SSH 隧道或受保护的 HTTPS 反向代理。管理链接含访问密钥，请勿分享。后续在相同目录沿用 `-p magpie-gg`。

## 只用 docker run 或 NAS 管理面板

在克隆的项目根目录执行 `docker build -f docker/Dockerfile -t magpie-gg-gateway:local .`。在原容器的部署配置里将镜像替换为 `magpie-gg-gateway:local`，保留其余参数，加入下列选项。`seccomp.json` 是宿主机上 Docker 客户端读取的文件，无需挂载进容器。

```sh
--init --shm-size=512m \
--security-opt no-new-privileges=true \
--security-opt "seccomp=$PWD/docker/seccomp.json"
```

重新创建容器后，运行 `docker exec <容器名> node /opt/magpie-gg-gateway/docker/check.mjs`。如果面板无法配置自定义 seccomp，请改用 Docker Compose 或联系管理员。

## 沙箱和常见问题

| 现象 | 检查方法 |
| --- | --- |
| 仍提示找不到 Chrome 或 Edge | 先看自检结果和 Magpie 里启用的插件版本。容器应有 `/usr/lib/chromium/chromium-headless-shell`。删除指向宿主机的旧 `browserPath`，它的优先级高于镜像内的 `GGGATEWAY_BROWSER_PATH`。 |
| 沙箱启动失败、`No usable sandbox` | 以默认 `nonroot` 用户运行，核对自检和 `docker inspect` 中的 seccomp 配置。宿主机必须允许非特权用户命名空间。AppArmor、托管平台或嵌套容器还可能有额外限制，请让管理员按本机策略检查。 |
| 浏览器打开后异常退出 | 检查内存限制和 `/dev/shm`，确认 `/tmp` 和 `/config` 可写。自定义极简能力列表也会影响沙箱启动。 |
| 自检通过，但登录返回 401、403 或无模型 | 检查服务器访问 Google 的网络、账号权限、会话有效期和初次设置。自检只确认本地运行环境。不要在 issue 中附上会话、密钥或完整日志。 |
| 输入框报 `unexpected EOF` | Magpie 的输入请求有大小限制，可仅粘贴 `cookies` 数组或在界面导入 JSON 文件。 |

[seccomp.json](../docker/seccomp.json) 以 [Moby 默认策略 8c7b0d2](https://github.com/moby/profiles/blob/8c7b0d245fcc96dcb12ded02e1c2a976933cda90/seccomp/default.json) 为基础，按 [Apache 2.0 许可证](../docker/LICENSE.moby) 分发。文件中四条标有 `Added for Chromium sandbox` 的规则允许 `unshare(CLONE_NEWUSER)` 和 `clone` 的三种命名空间组合，即用户、PID、用户加 PID 加网络。其余条目与该上游版本一致。该策略作用于整个 Magpie 容器，包括其中的其他插件，可能和本机 Docker 的内置版本不同。请只运行可信插件。不要启用特权容器、关闭 seccomp 或禁用浏览器沙箱。

本次在 Linux amd64 上以 Docker 29、Compose 2.40、Magpie v0.1.6969 和 Chromium Headless Shell 156 验证。临时测试引擎没有启用默认网桥，构建时单独指定了网络，离线上游测试使用本地模拟网页。没有使用个人 Google 账号，也未实测 ARM64 或你的服务器。
