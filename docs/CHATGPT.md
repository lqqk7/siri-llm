# 通过 Mac 桥接让 ChatGPT 订阅回答 Siri

仅在 iPhone 上使用 Surge 时，可直接选择[本机订阅登录](SURGE-LOGIN.md)。下面的安装和配对步骤只适用于 Mac 桥接。

这个 Fork 添加了「ChatGPT 订阅」服务商。Mac 上的官方 Codex CLI 负责登录和生成回答，使用当前 ChatGPT 账号可用的 Codex 额度。订阅和组织权限决定可用性。原来的「ChatGPT」仍使用 OpenAI API，按 API 计费。两种模式各自保存设置，订阅登录失效不会自动改走 API。

- 支持文字问答、带上下文的追问、写作工具的「撰写」。Siri 脚本把必要的文字上下文交给 Mac，再由 Codex 发往 OpenAI。不会读取 ChatGPT 网页会话或导入聊天记录。
- 订阅模式不会在 Siri 提示词中自动加入设备日期、时间和时区。需要当地时间时请注明城市。这一设置只影响脚本附加的文字，不改变系统时区或 Codex 自身的环境信息。
- 订阅模式的模型为 `auto`，由 Codex 选择。画图、识图、联网搜索、指定模型和自定义输出 token 上限暂不支持。原 API 服务商的参数会保留。
- 使用订阅时，Mac 必须开机、联网并运行桥接服务。iPhone 还需要一条能到达这台 Mac 的私网 HTTPS 路径。iCloud 同步模块无法替代这条连接。

## 1. 在 Mac 登录

准备 Node.js 20.3 以上和近期的 [Codex CLI](https://developers.openai.com/codex/cli/)。桥接服务只使用 Node 标准库，使用仓库中已构建的脚本无需安装 npm 依赖。在仓库根目录执行以下命令。

```bash
npm run chatgpt:login
```

已有 ChatGPT 登录会直接复用。尚未登录时，在官方页面选择 ChatGPT 并完成授权。用 `npm run chatgpt:status` 检查登录方式。若本机 Codex 已用其他方式登录，桥接会停止，避免覆盖现有账户。需要隔离账户时，可以在上述命令之前设置独立的 `CODEX_HOME`，此后登录和启动都使用同一个目录。

```bash
npm run chatgpt:pair
npm run chatgpt:start
```

第一条命令只在交互终端显示配对密钥，请只填入自己设备上的设置面板。第二条命令在前台监听 `127.0.0.1:8765`。按 Control+C 停止。每次请求都会检查登录状态，文字经标准输入交给临时的 [codex exec 会话](https://developers.openai.com/codex/noninteractive/)。桥接使用独立空工作目录，禁用命令行工具、插件、记忆和网页搜索，跳过用户配置，不继承环境变量中的 API 密钥。认证和账户资料仍由[官方客户端](https://developers.openai.com/codex/auth/)管理。

## 2. 选择连接地址

| 使用位置 | 面板中的 Mac 地址 |
| --- | --- |
| Mac 本机 | 保留默认的 `http://127.0.0.1:8765/v1` |
| iPhone | 自己已配置的私网 HTTPS 地址，例如 `https://my-mac.home.arpa/v1` |

手机上的 `127.0.0.1` 指向手机自己。手机连接时，请让自有私网 HTTPS 反向代理在 Mac 上把 `/v1/models` 和 `/v1/chat/completions` 原路径转发到 `http://127.0.0.1:8765`，保留 Authorization 请求头。只允许自己的设备访问，使用设备已信任、名称匹配的 TLS 证书，并关闭敏感请求日志。客户端支持 HTTPS 的私网 IPv4 地址、`.local`、`.home.arpa` 和 `.ts.net` 名称。名称校验不能替代证书校验和访问控制。

桥接不会自动创建反向代理、开放局域网监听或安装证书。没有受信任的私网连接时，先用 Mac 本地测试。离家后也需要手机能经私网到达 Mac。不要在路由器上转发公网端口。

## 3. 在设备上配对

1. 使用[本 Fork 的 Surge 模块](https://raw.githubusercontent.com/lqqk7/siri-llm/main/Siri.LLM.sgmodule)。Siri 接管仍依赖[原项目所需的系统环境、脚本与 MITM](USAGE.md)。仅执行上述终端命令不会改动 Surge。不要与原版模块同时启用。
2. iPhone 从「设置 → 千问 → 反馈与申诉」进入，Mac 在浏览器打开 `https://oauth2-open.qianwen.com/gateway/oauth/banned`。确认浏览器已跳到 `https://siri-llm.invalid/siri-llm/` 下的本地面板。该域名仅供模块拦截，无法加载时请检查脚本和模块是否一并更新。不要把密钥填到千问页面。
3. 在「对话模型」中选「ChatGPT 订阅」，填 Mac 地址和配对密钥。点「发送测试」，收到回答后保存。更换 Mac 地址时需重新配对。不要粘贴密码、API Key、Cookie 或 OAuth 令牌，也不要把配对密钥放入模块参数或订阅链接。

## 验证和恢复

- `npm run chatgpt:smoke` 使用仓库内打包后的脚本和模拟的 Siri 请求，向真实订阅发送一次简短算术题。测试只使用随机回环端口和临时密钥，不依赖已运行的桥接服务。它无法验证真机上的 Siri 拦截、证书或私网。
- 「选择模型」只检查配对，返回 `auto`。发送测试、脚本自检和实际对话会使用订阅额度。服务一次处理一条请求，上限 80 条消息、128 KiB、55 秒。超时或断连会取消本地进程，已经发出的请求仍可能计入用量。
- 遇到登录错误，先检查 `npm run chatgpt:status`。遇到配对错误，重新运行 `npm run chatgpt:pair`。配对密钥保存在 Mac 的 `~/.siri-llm/pairing.key` 和设备的脚本本地存储中。持有它且能访问桥接服务的设备可以消耗订阅额度。
- 若需撤销配对，请先停止服务，执行 `npm run chatgpt:pair -- --rotate`，再启动服务并在自己的设备上更新密钥。切回原 API 服务商可恢复旧设置。若要停用整个模块，请在 Surge 内关闭模块并停止 Mac 上的桥接服务。
