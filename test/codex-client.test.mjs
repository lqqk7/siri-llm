import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { createBridge } from "../bridge/http.mjs";
import { ARGUMENTS } from "../src/arguments.mjs";
import { normalizeCodexURL } from "../src/codex.mjs";
import { resolveConfig } from "../src/config.mjs";
import { SIRI_HOST } from "../src/constants.mjs";
import { run } from "../src/main.mjs";
import { readSettings } from "../src/settings.mjs";
import { handleApi } from "../src/web-api.mjs";
import { argString, composeBody, joinDeltas, parseFrames, siriBody, stubHttp, visionBody } from "./helpers.mjs";
import { openPanel } from "./panel-harness.mjs";

const key = "demo" + "x".repeat(35) + "last";
const pairing = { Provider: "codex", CodexKey: key };
const api = (name, body = {}) => handleApi(name, JSON.stringify(body));
const text = value => [{ type: "text", text: value }];

// 真正的 HTTP 服务绑定随机回环端口。只替换最后执行 Codex 的函数，不使用账号或访问外网。
async function start(t, ask) {
	const server = createBridge({ key, ask });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	return "http://127.0.0.1:" + server.address().port;
}

test("订阅地址只接受回环与受限的 HTTPS 私网地址，禁止凭据、参数和路径注入", () => {
	assert.equal(normalizeCodexURL(""), "http://127.0.0.1:8765/v1");
	for (const base of ["http://127.0.0.1:9876", "http://[::1]", "http://localhost", "https://mac.local", "https://mac.home.arpa", "https://mac.tail123.ts.net", "https://100.64.0.12", "https://192.168.1.100:8443", "https://172.31.1.2", "https://10.0.0.1"]) {
		for (const suffix of ["", "/", "/v1", "/v1/"]) assert.equal(normalizeCodexURL(base + suffix), base + "/v1");
	}
	for (const url of [
		"http://mac.local", "http://192.168.1.7", "http://localhost.example.com", "http://127.0.0.1@evil.local", "https://a:b@mac.local", "https://mac.local.evil.net", "https://api.openai.com", "https://mac.ts.net/v1#secret",
		"https://mac.ts.net?token=x", "http://127.0.0.1\\@evil.local", "http://127.0.0.1:0", "https://mac.local:65536", "https://mac.local/%2e%2e/v1", "https://mac.local/v1/chat/completions",
		"https://mac..local", "https://192.168.999.1", "https://010.0.0.1", "https://172.32.0.1", "https://100.128.0.1", "https://00127.0.0.1", "https://mac.local\n.example.com",
	]) {
		assert.equal(normalizeCodexURL(url), "", url);
		assert.equal(resolveConfig({ ...pairing, CodexURL: url }).ok, false);
	}
});

test("配对只认设置面板，模块不能提供或替换凭据和地址，订阅不回退到 API", async () => {
	surge.reset();
	assert.ok(!ARGUMENTS.some(item => item.name.startsWith("Codex")));
	globalThis.$argument = argString({ ...pairing, CodexURL: "https://elsewhere.local", CodexModel: "other", OpenAIKey: "sk-test" });
	const state = await api("state");
	assert.equal(state.config.ok, false);
	assert.equal(state.secrets.CodexKey, null);
	assert.equal(state.values.CodexURL, "http://127.0.0.1:8765/v1");
	for (const bad of ["sk-" + "s".repeat(40), "a".repeat(42), "a".repeat(44), "eyJ.test.token", "not a key"]) {
		await assert.rejects(api("save", { set: { CodexKey: bad } }), /配对密钥/);
	}
	await assert.rejects(api("save", { set: { CodexModel: "custom" } }), /auto/);
	const saved = await api("save", { set: pairing });
	assert.equal(saved.config.ok, true);
	assert.equal(saved.values.CodexModel, "auto");
	assert.equal(saved.values.CodexKey, undefined);
	assert.equal(resolveConfig({ ...pairing, MaxTokens: "40" }).maxTokens, undefined);
	assert.equal(saved.secrets.CodexKey.hint, "demo…last");
	assert.ok(!JSON.stringify(saved).includes(key));
	assert.equal(surge.calls.length, 0);
});

test("地址变更必须重新配对，测试、模型列表、保存、移除设置全路径生效", async () => {
	surge.reset();
	globalThis.$argument = undefined;
	await api("save", { set: { ...pairing, CodexURL: "https://mac.local" } });
	const change = { CodexURL: "https://other.local" };
	for (const name of ["test", "models"]) await assert.rejects(api(name, { values: change }), /重新填写配对密钥/);
	await assert.rejects(api("save", { set: change }), /重新填写配对密钥/);
	await assert.rejects(api("save", { remove: ["CodexURL"] }), /重新填写配对密钥/);
	assert.equal(readSettings().CodexURL, "https://mac.local/v1");
	assert.equal(surge.calls.length, 0);
	const reset = await api("save", { set: { ...change, CodexKey: "" } });
	assert.equal(reset.config.ok, false);
	assert.equal(reset.secrets.CodexKey, null);
});

test("面板选择订阅、测试、列模型、保存配对、切换回 API，保留原来的绘图设置", async t => {
	const url = await start(t, async () => "pong");
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "sk-test", ImageProvider: "openai", WebSearch: "1", Policy: "proxy" } });
	panel.choose(panel.select("对话模型", "服务商"), "codex");
	assert.deepEqual(panel.labels("对话模型"), ["服务商", "Mac 地址", "配对密钥", "模型"]);
	assert.ok(!panel.titles().includes("绘图"));
	assert.ok(!panel.titles().includes("联网搜索"));
	for (const cmd of ["login", "pair", "start"]) assert.ok(panel.section("对话模型").textContent.includes("npm run chatgpt:" + cmd));
	panel.type(panel.input("对话模型", "Mac 地址"), url);
	panel.type(panel.input("对话模型", "配对密钥"), key);
	panel.button("选择").click();
	await panel.settle();
	assert.deepEqual(panel.sheetItems(), ["auto"]);
	panel.button("auto").click();
	panel.cardButton("测试连接", "发送测试").click();
	await panel.settle();
	assert.equal(panel.section("测试连接").querySelector(".reply").textContent, "pong");
	assert.deepEqual(readSettings(), {});
	assert.deepEqual(surge.calls.map(call => call.url), [url + "/v1/models", url + "/v1/chat/completions"]);
	for (const call of surge.calls) {
		assert.equal(call["auto-redirect"], false);
		assert.equal(call.headers.Authorization, "Bearer " + key);
		assert.equal(call.policy, "DIRECT");
	}
	panel.button("保存").click();
	await panel.settle();
	assert.equal(panel.input("对话模型", "配对密钥").attrs.placeholder, "已填写 demo…last");
	assert.ok(!panel.dump().includes(key));
	const state = await api("state");
	assert.equal(state.config.image, null);
	assert.equal((await api("draw")).ok, false);
	assert.equal((await api("models", { target: "image" })).ok, false);
	assert.equal(surge.calls.length, 2);
	panel.choose(panel.select("对话模型", "服务商"), "openai");
	assert.ok(panel.titles().includes("绘图"));
	assert.equal(panel.value("绘图", "服务商"), "ChatGPT");
	assert.ok(!panel.dump().includes(key));
});

test("经本机桥接完成 Siri 文字、追问和写作，旧 API 参数、工具和图片不会转发", async t => {
	const turns = [];
	const url = await start(t, async messages => {
		turns.push(messages);
		return turns.length === 3 ? "正文\n@@@\n简短\n正式\n详细" : "已收到";
	});
	surge.reset();
	const argument = argString({ Provider: "openai", OpenAIKey: "sk-test", ImageProvider: "openai", WebSearch: "1", ThinkingLevel: "high" });
	await api("save", { set: { ...pairing, CodexURL: url } });
	async function request(body, url) {
		setInput({ argument, body, url });
		await run();
		const frames = parseFrames(surge.done.at(-1).response.body);
		return { frames, ...joinDeltas(frames) };
	}
	const first = await request(siriBody(text("第一问")));
	assert.equal(first.json.content, "已收到");
	assert.match(turns[0][0].content, /未提供设备日期、时间和时区/);
	assert.doesNotMatch(turns[0][0].content, /当前时间：|Asia\/Shanghai|America\/Los_Angeles|UTC[+-]/);
	const session = first.frames.find(frame => frame.event === "session.created").data["session.created"].id;
	await request({ ...siriBody(text("第二问")), previous_choice_id: "c1" }, `https://${SIRI_HOST}/v1/sessions/${session}/responses`);
	assert.deepEqual(turns[1].slice(1).map(m => m.content), ["第一问", "已收到", "第二问"]);
	const compose = await request(composeBody(text("写一封信")));
	assert.deepEqual(compose.json, { body: "正文", refinements: ["简短", "正式", "详细"] });
	const photo = { type: "image_url", image_url: { url: "data:image/jpeg;base64,QUJDRA==" } };
	const vision = await request(visionBody([photo]));
	assert.match(vision.json.content, /不能识图/);
	assert.equal(turns.length, 3);
	await request(siriBody([photo, ...text("看看")]));
	assert.equal(turns.length, 4);
	for (const call of surge.calls) {
		assert.equal(call.url, url + "/v1/chat/completions");
		assert.deepEqual(Object.keys(JSON.parse(call.body)).sort(), ["messages", "model", "stream"]);
		assert.doesNotMatch(JSON.stringify(call), /sk-test|QUJDRA/);
	}
	assert.deepEqual(surge.blocked, []);
});

test("订阅连接中断不重发、不走 API、不把请求放行给千问", async t => {
	surge.reset();
	setInput({ argument: argString({ OpenAIKey: "sk-test" }), body: siriBody(text("问题")) });
	await api("save", { set: pairing });
	const seen = stubHttp(t, "post", (_, callback) => callback("connection reset"));
	await run();
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "http://127.0.0.1:8765/v1/chat/completions");
	assert.match(joinDeltas(parseFrames(surge.done[0].response.body)).json.content, /请求失败/);
});

test("代理层回显请求头时，面板与请求记录不含配对密钥", async t => {
	surge.reset();
	globalThis.$argument = undefined;
	await api("save", { set: pairing });
	stubHttp(t, "post", (options, callback) => callback(null, { status: 401 }, JSON.stringify({ error: { message: options.headers.Authorization } })));
	stubHttp(t, "get", (options, callback) => callback("连接失败 " + options.headers.Authorization));
	for (const action of ["test", "models"]) {
		const result = await api(action);
		assert.equal(result.ok, false);
		assert.ok(!result.error.includes(key));
		assert.match(result.error, /redacted/);
	}
	assert.ok(!JSON.stringify(await api("state")).includes(key));
});

test("即使返回意外的工具请求，也不会调用旧绘图接口或转发原问题", async t => {
	surge.reset();
	setInput({ argument: argString({ ImageProvider: "openai", OpenAIKey: "sk-test" }), body: siriBody(text("画一朵花")) });
	await api("save", { set: pairing });
	const tool = { type: "function", function: { name: "generate_image", arguments: '{"prompt":"flower"}' } };
	const seen = stubHttp(t, "post", (_, callback) => callback(null, { status: 200 }, JSON.stringify({ choices: [{ message: { content: null, tool_calls: [tool] } }] })));
	await run();
	assert.equal(seen.length, 1);
	assert.match(joinDeltas(parseFrames(surge.done[0].response.body)).json.content, /请求失败/);
	assert.equal(surge.notifications.length, 0);
});
