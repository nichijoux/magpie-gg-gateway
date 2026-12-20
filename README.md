# Google AI Studio · GG

Magpie 的本地供应商插件，ID 为 `gggateway`。可以**在 Magpie 的输入框直接粘贴 Google 会话 JSON**，也可以选择网页登录。登录成功后，插件会读取账号的 AI Studio 对话模型，交给 Magpie 列出和调用。

**Docker 和无桌面的 Linux 服务器不需要安装浏览器。** 0.4.0 起，插件在首次使用时自动安装和托管 [AIStudio2API v0.4.1](https://github.com/Mag1cFall/AIStudio2API/releases/tag/v0.4.1)。直接在 Magpie 粘贴自己的 Cookie JSON，无需打开新页面、填写网关地址或 API Key。桌面端仍支持专用窗口登录。

## Docker 安装或升级

保留现有 Magpie 官方镜像和 `/config` 卷。首次安装时执行

```sh
docker exec magpie magpie plugin add github:nichijoux/magpie-gg-gateway
docker exec magpie magpie plugin list
```

已安装的用户在 Magpie 插件页更新到 **0.4.0** 或更新版本。也可以运行 `docker exec magpie magpie plugin update`，这会更新所有已安装的插件。从旧版浏览器模式切换后，请在供应商页**重新粘贴一次完整的 Cookie JSON**。无需重建镜像。若之前配置了浏览器模式，可在插件选项设置 `{"engine":"managed"}`。

- [Docker 使用、自检和离线安装](docs/docker.md)
- [实现原理和测试](docs/architecture.md)
- [可选浏览器镜像与旧账号](docs/docker-browser.md)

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
  { "domain": ".google.com", "name": "__Secure-1PSID", "value": "EXAMPLE_ONLY", "path": "/", "httpOnly": true },
  { "domain": ".google.com", "name": "__Secure-1PAPISID", "value": "EXAMPLE_ONLY", "path": "/", "secure": true },
  { "domain": ".google.com", "name": "__Secure-3PAPISID", "value": "EXAMPLE_ONLY", "path": "/", "secure": true }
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

输入框每次处理一个账号。插件检查 Cookie 的域名、过期时间和完整性。托管模式要求至少包含 `__Secure-1PSID`、`SAPISID`、`__Secure-1PAPISID` 和 `__Secure-3PAPISID`，请直接使用完整导出，保留 HttpOnly Cookie。上表仅表示结构，登录仍需通过 Google 验证。单独的 API Key、Google Cloud 服务账号文件、OAuth 客户端密钥和配额配置无法恢复网页登录。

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

## 选择运行模式

| 插件选项 | 适用环境 |
| --- | --- |
| `{"engine":"auto"}` | 默认值。Linux Docker 或没有桌面显示的 Linux 使用托管模式。其他桌面环境使用浏览器模式。 |
| `{"engine":"managed"}` | Linux amd64 / arm64。插件校验固定版本的后端，使用回环接口完成登录、模型发现和对话。服务器需要能访问 Google AI Studio。 |
| `{"engine":"browser"}` | 使用本机的 Chrome、Edge 或 Chromium。桌面网页登录需要完整浏览器和可用桌面。 |

`engine` 优先于环境变量 `GGGATEWAY_ENGINE`。浏览器模式可用 `browserPath` 指定可信的浏览器可执行文件绝对路径，或设置 `GGGATEWAY_BROWSER_PATH`。`browserIdleSeconds` 控制 JSON 会话共用的后台浏览器空闲时间，默认 120 秒，范围为 0 到 3600。托管模式忽略浏览器路径。

## 数据与限制

- **Cookie JSON 等同于登录凭据。** 只在自己信任的 Magpie 中使用。不要放进命令、聊天、工单或代码仓库。插件只导入限定 Google 域的 Cookie，忽略导出文件中的脚本、跳转地址和本地存储。不会主动读取日常浏览器资料。
- Magpie 保存本机账号引用。`gggateway/profiles/<UUID>/catalog.json` 包含邮箱和模型。托管模式由 AIStudio2API 保存会话，同一邮箱重新导入会更新对应的登录状态。请保护 `gggateway/native/` 和整个数据卷，见[数据说明](docs/docker.md#运行和数据)。
- 浏览器模式的 JSON 账号以 `session.bin` 保存会话，本地密钥 `gggateway/session.key` 与会话在同一个数据卷。网页登录有独立的 `browser/` 目录。删除 Magpie 账号后，后端或浏览器资料可能保留。如需撤销访问，可在 Google 安全设置中退出对应会话。
- 每个账号同时处理一条请求。支持文字、流式回答和函数调用。托管模式转发 OpenAI 格式的工具声明和结果，浏览器模式通过文字约定工具调用。工具由客户端决定是否执行。
- 本插件是非官方集成。Google 的账号权限、验证要求、设备绑定、地区和会话有效期均可能影响使用。请先在个人电脑上确认账号可使用 AI Studio。会话过期后重新导出并粘贴。
