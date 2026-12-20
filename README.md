# Google AI Studio · GG

Magpie 的本地供应商插件，ID 为 `gggateway`。可以**在 Magpie 的输入框直接粘贴 Google 会话 JSON**，也可以选择网页登录。登录成功后，插件会读取账号的 AI Studio 对话模型，交给 Magpie 列出和调用。

无需手机、GGGateway 服务、网关地址或 API Key。**粘贴 JSON 和导入文件都不会跳转或弹窗**。运行 Magpie 的环境需要能访问 Google AI Studio，并安装 Chromium Headless Shell、Chrome 或 Edge。

## Docker 安装或升级

请先看 **[Docker 部署指南](docs/docker.md)**。0.3.0 提供基于官方 Magpie 的 [Dockerfile](docker/Dockerfile)、[现有服务叠加配置](docker/compose.browser.yaml) 和 [全新安装配置](docker/compose.yaml)。镜像包含精简的 Chromium 无头浏览器和本插件，无需桌面。只在宿主机安装浏览器无法供容器内的插件使用。

新导入的 JSON 账号复用同一个后台浏览器进程，账号之间用独立的浏览器上下文隔离。页面用完即关，整个进程默认空闲 120 秒后退出。仍会加载 AI Studio 网页。

## 本地安装

使用支持插件账号登录与导入的 [Magpie](https://github.com/yetone/magpie)。将 ZIP 解压到长期保留的本地目录，进入有 `package.json` 和 `index.mjs` 的那一层，运行

```powershell
magpie plugin add .
```

如果已在其他位置打开 PowerShell，也可以给出插件目录的绝对路径。安装后请保留这个目录。插件没有需要额外安装的 npm 运行时依赖，Magpie 会用自己的 Bun 插件宿主加载它。

从旧版 0.1 升级时，请在 Magpie 中停用旧目录的插件，或者在原位置更新后重启 Magpie。原先的网关账号需要重新添加为 Google 账号。看到要求填网关地址的界面，说明仍在使用旧版。

## 在 Magpie 里粘贴 JSON

1. 打开 **供应商 → 添加供应商 → 来自插件 → Google AI Studio · GG**。首次使用时可直接看到“添加第一个供应商”。
2. 如果显示登录方式，选 **粘贴 AI Studio 会话 JSON**。无桌面 Linux 会直接显示遮蔽输入框。把一个账号的完整 JSON 粘贴进去，点 **下一步**。支持直接粘贴带缩进、换行的 JSON。
3. 等待后台验证。成功后可在供应商页查看账号和模型。若模型列表仍为空，点击刷新模型。格式不对时会在原输入框提示。

![Magpie 中文界面中的 Google AI Studio 会话 JSON 输入框](docs/paste-json.png)

### 可以粘贴什么

使用自己有权访问的 Google 账号的 Cookie JSON。推荐完整浏览器导出的 Cookie 数组。以下仅为结构示意，里面的值不能登录。

```json
[
  { "domain": ".google.com", "name": "SAPISID", "value": "EXAMPLE_ONLY", "path": "/", "secure": true },
  { "domain": ".google.com", "name": "SID", "value": "EXAMPLE_ONLY", "path": "/", "httpOnly": true }
]
```

也支持以下结构。

| 数据来源 | 结构示意 |
| --- | --- |
| 浏览器存储状态 | `{"cookies":[…],"origins":[…]}` |
| 包装的存储状态 | `{"storageState":{"cookies":[…]}}` |
| Cookie 键值对 | `{"SAPISID":"…","SID":"…"}` |
| Cookie 请求头的 JSON 包装 | `{"cookie":"SAPISID=…; SID=…"}` |
| 一个会话登录了多个 Google 账号 | `{"authUser":1,"cookies":[…]}`，序号从 0 开始 |

输入框每次处理一个账号。导入时会检查域名、过期时间以及 `SAPISID`、`__Secure-1PAPISID`、`__Secure-3PAPISID` 之一是否存在。通过格式检查后还要由 Google 接受会话并返回模型。单独的 API Key、Google Cloud 服务账号文件、OAuth 客户端密钥和配额配置都不能用来恢复网页登录。

实测版本的 [Magpie 输入框接口](https://github.com/yetone/magpie/blob/4bb6080fa8a0c44124409234c96d64afcbd4727e/internal/gui/plugins.go#L1143-L1190) 对整个请求有 64 KiB 的限制，包含 JSON 转义和外层字段。若粘贴整份浏览器存储状态出现 `unexpected EOF`，可以只复制其中的 `cookies` 数组，或在 Magpie 中直接导入文件。

### 其他入口

- **网页登录**（仅有桌面和完整浏览器的环境）。选择“在专用浏览器窗口登录 Google AI Studio”，在 Google 页面自己完成登录、验证和首次使用设置。看到可以输入提示词的对话页后，关闭这个专用窗口，让 Magpie 接着读取模型。无需关闭日常浏览器。只有这个选项会弹出窗口。
- **文件导入**。使用 Magpie 的“从文件导入账号”功能，可选多个 JSON 文件，也可把多个账号放在 `{"accounts":[{"cookies":[…]},{"cookies":[…]}]}` 中。单个文件最多 4 MiB，单次最多 100 个账号。每个账号会单独验证，数量较多时建议分批。

## 命令行

在 Magpie 所在的电脑上，任选一种添加方式。输入框方式请在命令运行后粘贴**一行** JSON，避免把登录凭据写进命令历史。

```powershell
# 1. 在隐藏输入提示中粘贴一个账号的 JSON
magpie plugin login gggateway 1

# 2. 有桌面环境时，也可选择专用窗口网页登录
magpie plugin login gggateway 2

# 3. 或者导入文件
magpie accounts import gggateway "D:\Private\studio.json"
```

查看账号和模型可运行

```powershell
magpie accounts gggateway
magpie provider refresh gggateway
```

模型 ID 形如 `gggateway/pg-<AI Studio 模型 ID>`。以刷新后的列表为准，可在 Magpie 里选择，也可从 Magpie 的 `/v1/models` 查询。`magpie provider test gggateway` 会实际发送测试请求，可能消耗模型额度。

### 浏览器与网络

- Linux 优先查找 `chromium-headless-shell`，Windows 默认查找 Chrome 和 Edge，macOS 支持 Chrome、Edge、Chromium。使用非标准安装目录时，可在 Magpie 的插件选项中设置 `{"browserPath":"D:\\Apps\\Chrome\\chrome.exe"}`，只填可信浏览器可执行文件的绝对路径。
- `browserPath` 优先于环境变量 `GGGATEWAY_BROWSER_PATH`，两者都未指定时自动查找。插件选项 `{"browserIdleSeconds":120}` 设置 JSON 账号的进程空闲超时，可填 0～3600 的整数秒，0 表示请求结束且无其他任务时立即关闭进程。
- 浏览器使用本机网络配置。若 Magpie 在另一台机器上运行，后台浏览器和会话目录也在那台机器上。网页登录需要那台机器的桌面。只在自己信任的 Magpie 实例中粘贴会话。
- 登录过期时插件会提示重新登录或粘贴最新 JSON。若未完成首次设置，请先在桌面浏览器打开 AI Studio 并完成操作，然后重新导入。看不到某个模型时请检查这个账号在网页里能否选用它，然后刷新。收到 429 时请稍后重试。

## 数据与限制

- **会话 JSON 等同于登录凭据**。请勿提交到 Git、粘贴到聊天或发送给他人。插件只导入限定 Google 域的 Cookie，忽略导出文件里的本地存储和跳转地址。它不会主动读取日常浏览器的用户目录。
- 每个账号在 Magpie 数据目录的 `gggateway/profiles/<UUID>/` 下保存目录信息 `catalog.json`。0.3.0 新导入的 JSON 会话以加密形式保存于 `session.bin`。本地密钥为 `gggateway/session.key`，与会话在同一数据卷，能读取整个目录的人仍可访问会话。请保护数据卷及备份。桌面网页登录和旧版账号保留独立 `browser/` 资料目录。旧版账号可重新粘贴 JSON 启用进程复用。无到期日 Cookie 按 7 天本地存储期限处理，Google 可随时使会话失效。
- 重新导入或在 Magpie 中移除账号后，旧浏览器资料可能保留。需要彻底清理时，先在 Magpie 中移除相应账号并退出 Magpie，核对 `catalog.json` 的邮箱与 `plugin-auth.json` 仍在使用的 UUID，只清理确认不用的资料目录。也可以在 Google 账号安全设置中退出对应会话。
- 每个账号同时处理一条请求。每次对话使用新的 AI Studio 临时页面，多轮历史、系统指令及工具结果会作为文字发送给 Google。目前支持文本、流式回答，以及由提示词约定的函数调用。插件不执行工具。暂不支持附件、原生函数调用、精确的采样参数控制及长回答自动续写。
- 这是基于 AI Studio 网页的非官方集成。界面、响应结构、账号权限或地区变化可能导致读取失败。已在 Windows Chrome 和 Linux Docker 的 Chromium Headless Shell 上用真实 Magpie、Bun 对接本机模拟站点，验证界面、账号导入、模型发现和生成。真实 Google 测试覆盖了未登录时的拒绝流程。尚未用有效的 Google 会话验证线上模型和回答。

详见 [GGGateway 原理与插件实现](docs/architecture.md)，其中列有源码依据和复现测试的步骤。
