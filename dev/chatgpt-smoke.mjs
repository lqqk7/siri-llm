// 手动执行才会调用一次真实订阅。无须安装 Surge、签发证书或创建长期配对密钥。
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { askCodex } from "../bridge/codex.mjs";
import { createBridge } from "../bridge/http.mjs";
import { joinDeltas, parseFrames, siriBody } from "../test/helpers.mjs";
import { createSurge } from "../test/surge-env.mjs";

const script = await readFile(new URL("../dist/SiriLLM.request.js", import.meta.url), "utf8");
const key = randomBytes(32).toString("hex").slice(0, 43);
const surge = createSurge();
const server = createBridge({ key, ask: askCodex });
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
	const url = "http://127.0.0.1:" + server.address().port + "/v1";
	surge.store.set("SiriLLMSettings", JSON.stringify({ Provider: "codex", CodexURL: url, CodexKey: key }));
	const started = Date.now();
	const body = siriBody([{ type: "text", text: "请计算 37 加 45，只回复阿拉伯数字，不加标点。" }]);
	vm.runInNewContext(script, {
		...surge.globals, setTimeout, clearTimeout, console: { log() {} },
		$argument: "",
		$request: { method: "POST", url: "https://prod-yabuli.qianwen.com/v1/sessions/responses", headers: {}, body: JSON.stringify(body) },
	});
	const { response } = await surge.waitDone();
	const reply = response && joinDeltas(parseFrames(response.body)).json.content.trim();
	if (surge.calls.length !== 1 || surge.calls[0].url !== url + "/chat/completions" || surge.blocked.length || reply !== "82") {
		const state = JSON.parse(surge.store.get("SiriLLM") || "{}");
		console.error("未通过。脚本请求次数 %d，脚本错误 %s。", surge.calls.length, state.error?.includes("登录") ? "请检查订阅登录" : "请检查配置、网络或返回格式");
		process.exitCode = 1;
	} else {
		console.log("通过。打包后的 Siri 脚本经本机桥接调用 Codex，返回 82，用时 %d 毫秒。", Date.now() - started);
	}
} finally {
	server.close();
	server.closeAllConnections();
}
