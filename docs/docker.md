# 在原有 Magpie 容器中使用 Google AI Studio · GG

0.4.0 起，[Magpie 官方镜像](https://usemagpie.ai/docs/docker) 可直接使用。Linux amd64 和 arm64 默认在容器里托管 [AIStudio2API v0.4.1](https://github.com/Mag1cFall/AIStudio2API/releases/tag/v0.4.1)。插件使用它的 Cookie 导入和模型接口。服务器无需安装 Chrome、Edge、Chromium、VNC，也无需增加容器、端口或特权。

## 1. 安装或更新插件

示例中的容器叫 `magpie`。如果使用 Compose，也可以把 `docker exec magpie` 换成 `docker compose exec magpie`。保留现有 `/config` 持久卷，确保运行 Magpie 的用户可以在其中写入和执行程序。

**已经通过 GitHub 安装**时，在 Magpie 插件页更新 `nichijoux/magpie-gg-gateway`。也可用以下命令，注意 `plugin update` 会更新已安装的所有插件。

```sh
docker exec magpie magpie plugin update
docker exec magpie magpie plugin list
```

**第一次添加**时运行

```sh
docker exec magpie magpie plugin add github:nichijoux/magpie-gg-gateway
docker exec magpie magpie plugin list
```

确认看到 `gggateway-magpie 0.4.0` 或更新版本，状态为 `on`。如果网页还在显示旧入口，请刷新页面。必要时在空闲时重启 Magpie 容器。

- 旧版本从 `/opt/magpie-gg-gateway` 等路径安装时，GitHub 更新不会覆盖本地目录。请先在插件页停用旧入口，再添加 GitHub 版，只启用一个提供 `gggateway` 的插件。
- 官方镜像无需填写插件选项。此前主动启用了浏览器模式，或沿用了自建镜像时，可在该插件选项中设置 `{"engine":"managed"}`。如需要保留其他选项，只修改 `engine`。
- 从 0.2 / 0.3 的浏览器模式切换后，旧账号需要**重新粘贴一次 JSON**。插件不会自动把旧浏览器资料交给新后端。要继续使用旧资料，可选择[可选浏览器模式](docker-browser.md)。

## 2. 在 Magpie 输入框登录

1. 在自己的电脑上确认该 Google 账号能正常打开 [AI Studio](https://aistudio.google.com/) 并完成首次设置。在已登录页面导出完整的 Google Cookie JSON，包含 HttpOnly Cookie。
2. 通过受保护的连接打开 Magpie，选择 **供应商 → 添加供应商 → 来自插件 → Google AI Studio · GG**。已有账号可选重新登录。
3. 粘贴一个账号的 JSON，点 **下一步**。支持多行 Cookie 数组、storageState 和[其他 JSON 结构](../README.md#可以粘贴什么)。插件只显示本地输入框。多个账号可用“从文件导入账号”。
4. 首次导入时插件自动下载约 27 MB 的 Linux 压缩包，校验压缩包和可执行文件的 SHA-256 后启动本地服务。成功后选择 `gggateway/pg-…` 模型。实际可用列表以该账号的返回结果为准。

可用以下命令查看账号和刷新模型。`provider test` 会发出真实请求，可能消耗额度。

```sh
docker exec magpie magpie accounts gggateway
docker exec magpie magpie provider refresh gggateway
# 可选
docker exec magpie magpie provider test gggateway
```

## 可选自检与离线安装

使用 GitHub 版插件时，如首次登录下载超时，先在服务器上运行自检。它使用容器中的 Node 安装并检查后端，成功时输出 `OK`。无需输入任何 Cookie，也不主动发送对话。

```sh
docker exec magpie node /config/magpie/plugins/node_modules/gggateway-magpie/docker/managed.mjs
```

如果容器不能下载 GitHub Releases，可在能访问 GitHub 的设备上从[固定版本发布页](https://github.com/Mag1cFall/AIStudio2API/releases/tag/v0.4.1)选择压缩包。运行 `docker exec magpie uname -m` 确认架构。

| 架构 | 文件 |
| --- | --- |
| `x86_64` | `aistudio2api-v0.4.1-linux-amd64.tar.gz` |
| `aarch64` | `aistudio2api-v0.4.1-linux-arm64.tar.gz` |

将对应文件传至 Docker 宿主机，在文件所在目录执行以下命令。下例为 amd64，arm64 请改文件名。不要解压或重打包。传入本地压缩包也会执行两次校验，哈希见 [install.mjs](../src/install.mjs)。

```sh
docker cp aistudio2api-v0.4.1-linux-amd64.tar.gz magpie:/tmp/gg-backend.tar.gz
docker exec magpie node /config/magpie/plugins/node_modules/gggateway-magpie/docker/managed.mjs /tmp/gg-backend.tar.gz
```

自检成功后回到步骤 2。离线安装只解决程序下载，正常登录和使用仍需服务器能够访问 Google AI Studio。

## 排查

| 现象 | 处理 |
| --- | --- |
| 提示找不到 Chrome 或 Edge | 核对插件版本、启用入口及 `engine`。切换到 `managed`，重新粘贴完整 JSON。 |
| 输入框提示缺少 Cookie | 检查是否包含有效的 `__Secure-1PSID`、`SAPISID`、`__Secure-1PAPISID`、`__Secure-3PAPISID`，以及域、路径和过期时间。需完整会话。 |
| `unexpected EOF` | 只粘贴 `cookies` 数组，或通过 Magpie 导入文件。 |
| 下载、执行或鉴权失败 | 运行上面的自检。确认 `/config` 支持执行和硬链接，检查空间、权限及网络。官方镜像已有 `curl`、`tar`、`gzip`、`flock`。升级后若旧后端仍在运行，在无请求时重启容器。 |
| 导入失败、无模型或提示验证 | 确认服务器能访问 AI Studio，账号有权限且无需补充验证。多账号会话的 `authUser` 从 0 开始。会话过期或设备绑定失效时，重新导出和粘贴。 |
| 刷新时有模型，调用时返回 429 | 检查该账号额度并稍后重试。插件固定使用选定的账号。 |

## 运行和数据

- 后端在容器内以 Magpie 用户运行，使用随机的回环端口、独立管理密码和 API 密钥。Magpie 命令行与网页共享同一个进程。后端按需启动，容器停止时退出，下次使用时自动恢复。停用插件后如需立即结束后端，可在空闲时重启容器。
- 默认目录为 `/config/magpie/gggateway/`。`native/bin/` 存放已校验的程序，`native/auth/` 和 `native/runtime/` 是后端的私有账号和运行数据，`native/service.json` 含本地鉴权信息。`profiles/<UUID>/catalog.json` 记录账号和模型。整卷及备份均应按登录凭据保护，不要将其提交、共享或作为日志上传。
- Magpie 移除账号后，后端可能保留已导入的会话。相同邮箱再次导入会更新后端中的该账号。需要撤销访问时，请在 Google 安全设置中退出对应会话。若要清理全部托管数据，先确认无其他账号使用、停止容器并核对卷路径，再清理该插件的 `native/` 目录，保留 Magpie 其他数据。
