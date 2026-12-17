# 在 iPhone 上用 ChatGPT 订阅

这个测试版把 OpenAI 的[开源应用登录流程](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)放进 Surge 脚本。iPhone 独立登录，直接请求 OpenAI，不用开启 Mac，也不用部署中转服务器。账号资格和用量以 OpenAI 授权页为准。

## 第一步　只测登录和一次问答

1. 在 iPhone 的 Surge 里停用「Siri 大模型 · 回调检查」。保持局域网代理共享和 HTTPS 解密关闭。不要开启请求体抓包，也不要把登录链接或抓包记录转发给别人。
2. 在「模块」中从 URL 安装[本机登录测试](https://raw.githubusercontent.com/lqqk7/siri-llm/codex/surge-chatgpt/Siri.LLM.LoginOnly.sgmodule)。启用脚本、模块和 Surge 网络接管。
3. 用 Safari 打开[本机订阅设置](http://127.0.0.1:6152/siri-llm/)，点 **Continue with ChatGPT**。只有本机回调检查通过后才会前往 OpenAI。只在官方网页登录。核对应用名称「Siri 大模型（lqqk7）」及请求权限，自行决定是否允许使用订阅额度。
4. 回到本机页面后，确认当前账号显示「已授权订阅」。点「测试一次问答」，脚本只会向当前账号的可用模型发送「请只回复 OK」。收到 OK 后页面会显示模型名。测试会消耗少量订阅额度。
5. 关闭标签页，重新打开本机订阅设置，确认登录仍在。登录版没有千问或 Siri 拦截规则，不会修改当前服务商。

登录页打不开时，先检查脚本有无下载成功、模块是否启用、Safari 使用的地址是否为 HTTP 且保留末尾斜杠。本版只使用本机端口 6152。不要把回调改成局域网地址，也不要开放端口。

## 第二步　需要接管 Siri 时再安装完整版

1. 停用「本机登录测试」和其他版本的 Siri 大模型模块，再安装[完整测试版](https://raw.githubusercontent.com/lqqk7/siri-llm/codex/surge-chatgpt/Siri.LLM.SurgeLogin.sgmodule)。同一版本的两个模块固定使用同一个脚本路径，以便复用本机登录。
2. 完整版沿用原项目的千问接管机制，要求 iOS 已配置千问，且用户愿意在该设备开启 Surge 的 HTTPS 解密并信任本人的证书。如果使用 iCloud 共享配置，请先切换到 iPhone 独立的本地配置副本，避免把证书私钥写进共享文件。启用前检查现有的解密域名和其他模块。完整模块只追加原版的千问、图片及本地面板主机。无需解密 ChatGPT 或 OpenAI。若不希望信任证书，可停在第一步。参见 [Surge 解密说明](https://manual.nssurge.com/http/mitm.html)和 [Apple 证书信任设置](https://support.apple.com/zh-cn/102390)。
3. 打开 iOS「设置 → 千问 → 反馈与申诉 → 模型设置」。选择「ChatGPT 订阅 · 本机」，按需点「登录或管理 ChatGPT」。回到原页面后点「刷新状态」，确认授权后保存。保留的「ChatGPT」对应 API，「ChatGPT 订阅 · Mac 桥接」沿用原有 Mac 登录。
4. 用 Siri 提一个简短的通用文字问题，再追问一句。核对 Surge 面板显示的服务商、最近一次请求结果以及实际回复。仅登录网页显示 OK 还没有验证 Siri 接管。

## 功能和隐私边界

- 本机订阅支持文字问答、追问和写作工具的撰写。它从[账号可用的模型列表](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)选择第一个可展示模型，按账号区分本地前文，向 Responses 接口发送本轮所需上下文。请求设置 `store: false` 和 `stream: true`。不自动附加设备时间、时区或文件，不调用绘图和搜索工具。
- 原 API、其他服务商和 Mac 桥接仍可手动选择。订阅失效时不会自动改用收费 API。明确关闭接管的功能会按原项目逻辑交给千问。关闭模块、脚本或解密也会停止相应的接管。
- 授权码通过本机回调交给脚本，用 PKCE 换取凭据，并核验 OpenAI 签名、签发方、受众、有效期和登录随机数。账号令牌保存在 [Surge 的脚本路径存储](https://manual.nssurge.com/scripting/api.html)中，不写到配置文件、浏览器存储或仓库。此存储没有系统钥匙串的保护承诺。只使用可信的脚本和模块，保持设备受保护。
- 使用时会在访问令牌即将过期时自动续期，成功后替换整组授权。不会定时唤醒，也不会自动续费。按 [OpenAI 当前令牌说明](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)，访问令牌有效期为一小时，刷新令牌每次成功轮换后重新获得 30 天有效期。长时间未使用、撤销或刷新令牌失效时，需要重新登录。刷新采用短期租约并在写入前复核，Surge 不提供跨实例原子锁，建议避免多设备或多个模块同时使用同一授权。
- 验证真实续期时，首次授权后至少间隔 65 分钟，再用同一设备点一次问答测试。无需更改系统时间或导出令牌。再次测试成功且没有重新登录，才可记录为实际续期验证。
- 退出时清除本机授权并尝试向 OpenAI 撤销。若远端未确认，请在 ChatGPT 的设置里断开该应用。升级到不同的脚本地址、删除模块或清理存储前请先退出。新地址可能需要重新登录。
- 若要还原，在设置面板改回原服务商并保存，退出本机订阅，再停用本测试模块。仅登录版无需改回服务商。请勿同时启用两套脚本。

## 本地构建与验证

使用 Node.js 20.19 或更新版本。运行 `npm ci`、`npm test` 和 `npm run build:surge-login`。默认生成本地相对路径的两个模块和 `dist/SiriLLM.siwc.js`。发布时先提交脚本，再将 `SCRIPT_BASE` 设为该提交的只读 `dist` 网址重新生成两个模块。原版构建命令和安装地址保持独立。

`test/siwc-runtime.test.mjs` 用临时密钥签发模拟身份令牌，跨多个脚本上下文验证登录、续期、保存设置、转换 Siri 回答和撤销。自动测试不会使用真实账号。
