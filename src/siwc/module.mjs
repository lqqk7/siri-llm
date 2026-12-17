import { renderModule } from "../module.mjs";
import { CALLBACK_PATTERN, LOCAL_PATTERN } from "./host.mjs";

export const VERSION = "1.8.0-beta.1";
export const FILE = "SiriLLM.siwc.js";

export function modules(scriptBase = "") {
	const base = scriptBase.replace(/\/+$/, "");
	const script = (base ? base + "/" : "") + FILE;
	const hooks = [
		`SiriLLM.local = type=http-request, pattern=${LOCAL_PATTERN}, requires-body=1, max-size=2048, timeout=60, engine=webview, script-path=${script}`,
		`SiriLLM.callback = type=http-request, pattern=${CALLBACK_PATTERN}, timeout=45, engine=webview, script-path=${script}`,
	].join("\n");
	const login = [
		"#!name = Siri 大模型 · 本机登录测试",
		"#!desc = 用 Safari 打开 http://127.0.0.1:6152/siri-llm/ 进行 ChatGPT 登录和单次测试。无需解密。不会接管 Siri。请关闭局域网代理共享。",
		"#!version = " + VERSION, "#!category = 测试", "", "[Script]", hooks, "",
	].join("\n");
	const full = renderModule({ version: VERSION, date: "2026-12-17 22:00:00", scriptBase: base })
		.replace(/^#!name = .*/m, "#!name = Siri 大模型 · 本机订阅测试")
		.replace(/^#!desc = /m, "#!desc = 先停用本机登录测试模块。ChatGPT 本机登录入口 http://127.0.0.1:6152/siri-llm/ 。Siri 接管需要原项目的 HTTPS 解密。\\n")
		.replace(/SiriLLM\.(?:request|account|image|web|panel)\.js/g, FILE)
		.replace("[Script]\n", "[Script]\n" + hooks + "\n");
	return { login, full };
}
