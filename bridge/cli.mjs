import { once } from "node:events";
import { account, askCodex, login } from "./codex.mjs";
import { createBridge } from "./http.mjs";
import { pairingKey } from "./pairing.mjs";

async function main([command, option]) {
	if (command === "pair") {
		if (!process.stdout.isTTY) throw new Error("请在交互终端运行配对命令，勿重定向密钥。");
		if (option && option !== "--rotate") throw new Error("重新配对请使用 npm run chatgpt:pair -- --rotate。");
		const key = await pairingKey({ rotate: option === "--rotate" });
		console.log("请仅粘贴到自己的 Siri 大模型 → ChatGPT 订阅 → 配对密钥。");
		console.log(key);
		if (option) console.log("请重启桥接服务并重新配对两端，旧密钥将在服务重启后失效。");
		return;
	}
	if (command === "login") await login();
	const type = await account(AbortSignal.timeout(10000));
	if (type !== "chatgpt") {
		if (type === "none") throw new Error("未登录。请在 Mac 运行 npm run chatgpt:login。");
		throw new Error("未确认 Codex 使用 ChatGPT 登录。请检查 codex login status。为避免 API 计费，已停止。");
	}
	console.log("已确认 Codex 使用 ChatGPT 登录。");
	if (command === "status" || command === "login") return;
	if (command !== "start") throw new Error("请选择 login、status、pair 或 start。");
	const server = createBridge({ key: await pairingKey(), ask: askCodex });
	server.listen(8765, "127.0.0.1");
	await once(server, "listening");
	console.log("本机地址 http://127.0.0.1:8765/v1 ，在另一终端运行 npm run chatgpt:pair 查看配对密钥。按 Ctrl+C 退出。");
	const stop = () => {
		server.close();
		server.closeAllConnections();
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

main(process.argv.slice(2)).catch(err => {
	const errors = {
		EADDRINUSE: "本机端口 8765 被占用，请先检查已有服务。",
		UNAVAILABLE: "无法启动官方 Codex CLI，请安装或更新后重试。",
		SIGN_IN_REQUIRED: "未确认 ChatGPT 登录。请检查 codex login status，已有其他登录时请使用独立的 CODEX_HOME。",
		TIMEOUT: "检查 Codex 登录超时。",
	};
	console.error(errors[err.code] ?? (err.code ? "操作失败，请检查本机权限和安装。" : err.message));
	process.exitCode = 1;
});
