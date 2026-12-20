# GGGateway 原理与 Magpie 插件实现

分析基于 [GGGateway 245aa1e](https://github.com/GoldenglowMeow/GGGateway/tree/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a) 和 [Magpie 4bb6080](https://github.com/yetone/magpie/tree/4bb6080fa8a0c44124409234c96d64afcbd4727e)。以下以 GGGateway 的 Android 实现为例。

## GGGateway 如何把一个 Google 账号变成可调用的模型

| 阶段 | 源码与作用 |
| --- | --- |
| 建立账号 | [AndroidSignerPool.kt](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/app/src/main/java/com/gggateway/app/AndroidSignerPool.kt#L538-L569) 创建网页登录环境，另有 [Cookie 导入](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/app/src/main/java/com/gggateway/app/AndroidSignerPool.kt#L785-L822)。[Authentication.kt](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/gateway/src/main/kotlin/com/gggateway/gateway/Authentication.kt#L49-L128) 解析 Cookie、域名、路径和有效期。 |
| 发现模型 | [PlaygroundClient.kt](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/gateway/src/main/kotlin/com/gggateway/gateway/PlaygroundClient.kt#L124-L217) 按账号读取 `ListModels` 和 `GetAiStudioBenefitTier`，分别获得目录与权益信息。 |
| 确定可用范围 | [Catalog.kt](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/gateway/src/main/kotlin/com/gggateway/gateway/Catalog.kt#L239-L287) 解析位置数组，识别模型名、输入输出限制、文字生成能力和套餐要求。目录还会排除仅适用其他操作的模型。 |
| 发起生成 | [PlaygroundClient.generate](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/gateway/src/main/kotlin/com/gggateway/gateway/PlaygroundClient.kt#L268-L356) 选择登录有效、符合模型条件且可调度的账号。上游是 AI Studio 网页服务，依赖 Google 会话和网页运行环境。 |
| 输出给客户端 | [WireDecoder.kt](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/gateway/src/main/kotlin/com/gggateway/gateway/WireDecoder.kt#L84-L133) 增量解析生成批次和结尾状态。[LocalGateway.kt](https://github.com/GoldenglowMeow/GGGateway/blob/245aa1ec87104db1ab0b5a95e9f1850ef83fb81a/Android/gateway/src/main/kotlin/com/gggateway/gateway/LocalGateway.kt#L213-L282) 提供客户端可访问的本地路由。 |

这里有两个不同的凭据层次。Google 会话决定 AI Studio 可以使用哪些模型，GGGateway 的网关密钥则控制哪些客户端可以连接它的服务。本插件直接处理第一层，客户端接入和路由由 Magpie 承担。

## 插件接入点

```mermaid
flowchart LR
  subgraph M[Magpie]
    Paste[遮蔽输入框]
    File[导入账号文件]
    Login[网页登录]
    Models[按账号列出模型]
    Chat[客户端请求]
  end
  Paste --> Parse[校验账号 JSON]
  File --> Parse
  Parse -->|Linux 服务器| Backend[本机 AIStudio2API]
  Parse -->|浏览器模式| Profile[独立浏览器上下文]
  Login --> Profile
  Profile --> Verify[读取 AI Studio 网页]
  Backend -->|按邮箱读取可调用模型| Save[保存本地引用与目录]
  Verify --> Save
  Save --> Models
  Chat -->|核对账号和模型| Route{账号模式}
  Route -->|托管| Backend
  Route -->|浏览器| Profile
```

### 托管模式

[入口](../index.mjs) 读取 `engine`，默认为 `auto`。Linux 容器和无桌面的 Linux 默认选择托管模式。插件不在加载和输入校验时下载程序。自行运维可参考 [Docker 指南](docker.md)。

1. [install.mjs](../src/install.mjs) 固定 [AIStudio2API v0.4.1](https://github.com/Mag1cFall/AIStudio2API/releases/tag/v0.4.1) 的 Linux amd64 和 arm64 发行物，按平台验证压缩包和程序的 SHA-256。并发安装时首次发布的文件保留，其他进程验证该文件后复用。代码仓库和 npm 包不包含第三方可执行文件。
2. [service.mjs](../src/service.mjs) 按数据目录启动本地进程，使用 `flock` 跨宿主互斥，管理接口和预览接口只监听回环地址。通过 `/proc/<PID>/exe`、健康检查及鉴权确认服务。运行目录权限为 0700，保存端口、PID 和随机管理凭据的文件权限为 0600。插件不把本机密钥发给 Magpie 客户端。
3. [local.mjs](../src/local.mjs) 使用本地 HTTP 访问受保护的管理接口与模型接口。管理操作使用独立 Cookie，模型请求使用内部 API 密钥，并按[上游的账号选择规则](https://github.com/Mag1cFall/AIStudio2API/blob/v0.4.1/README.md#L357-L362)固定邮箱。请求不继承客户端的 URL、代理头、Cookie 或 Authorization。
4. [backend.mjs](../src/backend.mjs) 提交经过域名与字段过滤的 Cookie，等待指定导入任务，使用后端确认的邮箱。重新登录时要求邮箱匹配。等待账号完成同步后，读取 `/v1/models` 与该账号的 `callable_models` 的交集，筛选文字对话模型。显式刷新会重读服务的目录，不主动执行测试生成。
5. [profiles.mjs](../src/profiles.mjs) 区分托管账号 `studioVersion: 2` 和原浏览器账号 `studioVersion: 1`。旧资料不自动迁移给新后端。Magpie 本地模型查询只读缓存，普通目录缓存 15 分钟。对话时核对账号和模型，剥掉 `pg-` 前缀，通过 OpenAI Chat Completions 转发消息与工具。在 JSON 或 SSE 回复中恢复模型 ID，不重试已经发出的生成请求。

### 账号

插件选项控制运行模式，测试替身由测试代码构造，粘贴的 JSON 无法指定后端地址、进程路径或脚本。

[provider.mjs](../src/provider.mjs) 注册 JSON 输入框和文件导入。桌面环境还提供独立窗口登录。

1. 第一项采用 [Magpie 支持的秘密输入问题](https://github.com/yetone/magpie/blob/4bb6080fa8a0c44124409234c96d64afcbd4727e/internal/plugin/host.js#L3247-L3270)。`type: "api"` 表示直接提交表单，`keyless` 和单个 `password` 问题使用户只需粘贴 JSON。插件把登录结果按 [Magpie 的账号记录约定](https://github.com/yetone/magpie/blob/4bb6080fa8a0c44124409234c96d64afcbd4727e/internal/plugin/host.js#L3657-L3670) 交还给宿主。这里的 `access` 是本机随机目录标识，无法带到另一台机器使用。
2. 第二项采用 [登录回调](https://github.com/yetone/magpie/blob/4bb6080fa8a0c44124409234c96d64afcbd4727e/internal/plugin/host.js#L3722-L3787)。设置 `opened: true`，由插件启动普通专用窗口，用户在 Google 页面完成验证后关闭它。登录期间不连接调试管道，插件不读取登录表单和验证码。
3. [auth.import](https://github.com/yetone/magpie/blob/4bb6080fa8a0c44124409234c96d64afcbd4727e/internal/plugin/host.js#L3801-L3823) 接收文件内容。[import.mjs](../src/import.mjs) 对文件和输入框使用同一套解析逻辑，按账号返回结果。批量导入按顺序验证，逐个反馈结果。

[profiles.mjs](../src/profiles.mjs) 只在读取到可用对话模型后发布账号。初次校验失败会尝试清理本次新建的目录。目录按 UUID 隔离，已有账号会核对已记录的身份。托管模式的会话由后端保存在私有数据目录，目录同步失败时可能已保存账号。桌面登录保留浏览器资料。浏览器模式的 JSON 会话由 [session.mjs](../src/session.mjs) 以 AES-256-GCM 保存，使用随机密钥、每次独立生成的 IV 和绑定账号 UUID 的附加数据。每次操作成功后只同步该导入上下文中符合域名和有效期限制的 Cookie。不会读取用户日常浏览器。密钥随数据卷保存，单独复制会话文件无法恢复。账户资料仍属敏感数据，不能随安装包或日志分享。

### 浏览器模式

[browser.mjs](../src/browser.mjs) 通过子进程的私有管道连接专用的后台 Chromium 实例，不监听外部调试端口。网页登录和旧资料继续使用各自的 `--user-data-dir`。无桌面的 Linux 服务器直接显示粘贴框，可选的浏览器镜像见 [Docker 浏览器指南](docker-browser.md)。

[pool.mjs](../src/pool.mjs) 管理新导入的 JSON 账号。同一个插件宿主首次访问时启动一个浏览器，多个同时到达的账号共用一次启动。每个账号请求独立的 BrowserContext，所有存储操作都显式指定该上下文。每次请求创建新的页面并按 CDP 会话 ID 分发事件，结束后移除监听并关闭页面。取消只影响当前账号。空闲上下文最多保留 4 个。进程在全部请求完成且空闲达到阈值后关闭，默认 120 秒。独立的 Magpie CLI 进程不会跨进程共享浏览器。进程丢失后下一次请求按需启动并恢复已保存的会话，不重放中断的请求。

在 Windows 的 Bun 宿主中，[browser-pipe.mjs](../src/browser-pipe.mjs) 用一个短生命周期的工作线程管理每次浏览器的两条管道，避免回收旧管道时干扰下一次连接。页面操作函数只在当前文档中编译一次，导航后重新获取引用。写入较长的消息时，按字节拆分并顺序发送。回归测试会在上一个浏览器退出后强制回收测试进程的旧对象，验证下一个页面能完整收到 880,000 字节的中文和表情文本。插件在实际运行时不主动触发垃圾回收。

[studio.mjs](../src/studio.mjs) 在目标网页加载时观察模型目录和套餐响应。[catalog.mjs](../src/catalog.mjs) 筛选支持文字对话的 Gemini 和 Gemma，去掉 `-latest` 别名、非聊天能力和已知套餐不允许的模型。若页面直接使用自身缓存，则从选择器提取带明确模型 ID 的可用项。套餐信息缺失时无法预判全部限制，最终权限由 Google 决定。

Magpie 请求本地列表时只读磁盘。普通读取的缓存期为 15 分钟，显式刷新会重新打开网页。同一账号在一个宿主内只接受一个正在运行的浏览器操作。发起生成前检查账号目录。生成页面使用 `temporary=true` 和所选模型 ID，页面提供模型选择器时还会核对选项。选错模型或账号发生变化时会停止发送。

[page.mjs](../src/page.mjs) 填入对话文字并点击运行。生成请求由网页自行构造并提交。插件观察相应的响应，使用 [Chrome 的网络事件](https://chromedevtools.github.io/devtools-protocol/tot/Network/#method-streamResourceContent) 获取增量数据，浏览器缺少该能力时读取完成的响应体。未识别到对应网络请求时，可读取页面上已稳定的模型回答。不会自动重复提交。

[frames.mjs](../src/frames.mjs) 区分生成帧、状态和嵌套数组，跳过思考片段。[conversation.mjs](../src/conversation.mjs) 将历史和工具声明组织为文字，工具响应仅在完整解析并核对声明的函数名后转交客户端。工具授权和执行仍由客户端负责。[chat.mjs](../src/chat.mjs) 生成 OpenAI Chat Completions 的 JSON 或 SSE，Magpie 负责其他客户端协议的转换。错误发生在首段文字之前时，调用方可读取 HTTP 错误码。首段之后中断时，响应流以错误事件结束。

## 如何复现

使用 Node.js 22 以上。真实宿主联调另需 Magpie 和 Bun。`test:managed` 使用本机模拟后端，全程无需浏览器。`test:magpie` 用 Chromium Headless Shell、Chrome 或 Edge 检查浏览器模式。以下命令在插件目录运行。

```powershell
npm test
bun test --timeout 35000
npm run test:managed
npm run test:magpie
```

若 Magpie 和 Bun 未加入 PATH，可以在运行宿主联调前设置 `MAGPIE_BIN` 和 `MAGPIE_BUN`，值为可执行文件的绝对路径。

- [托管模式测试](../test/backend.test.mjs) 使用[模拟管理与模型接口](../test/managed-site.mjs)，验证导入任务、按邮箱路由、管理员会话续期、模型交集、流式工具回复、错误脱敏和取消。`npm run test:managed` 会启动真实 Magpie，通过同一组模拟接口检查文件与输入框导入、刷新、工具调用和六种客户端请求。
- [账号测试](../test/accounts.test.mjs) 验证格式、错误、密钥不回显、本地缓存、账号隔离和模型归属。
- [浏览器测试](../test/browser.test.mjs) 使用全新的临时资料，检查 Cookie 持久化、本机站点的模型发现、流式增量、拒绝、取消和页面回退。未找到浏览器时这些用例会标为跳过。
- [浏览器池测试](../test/pool.test.mjs) 检查同进程并发隔离、取消、空闲回收、进程异常退出、会话落盘和恢复。
- [协议测试](../test/protocol.test.mjs) 验证位置数组、分片、状态、历史、工具声明和 SSE 错误。
- [宿主联调](../test/magpie.mjs) 启动便携式 Magpie，使用 [原生界面](../test/ui.mjs) 校验正式入口和错误输入。随后在临时插件入口注入[本机模拟站点](../test/site.mjs)，通过真实 Chromium 浏览器提交多行模拟 JSON，检查保存、文件导入、刷新、Chat、Responses、Messages 和 Gemini 格式。网页登录回调使用测试标记，无需登录任何个人账号。

联调不占用现有 Magpie 配置。模拟站点只验证接口与交互行为，无法确认 Google 当前为某个真实账号开放的模型，也无法证明每种 Google 网页布局都能正常工作。
