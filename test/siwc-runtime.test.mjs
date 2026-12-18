import assert from "node:assert/strict";
import { generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { bundleOptions } from "../bundle-options.mjs";
import { PANEL, ORIGIN, request } from "../src/siwc/host.mjs";
import { modules, FILE, VERSION } from "../src/siwc/module.mjs";
import { createSurge } from "./surge-env.mjs";
import { openPanel } from "./panel-harness.mjs";
import { runPage } from "./fake-dom.mjs";
import { AGENTS, joinDeltas, parseFrames, siriBody, visionBody } from "./helpers.mjs";

const { outputFiles } = await build({
	...bundleOptions, entryPoints: { "SiriLLM.siwc": "src/siwc/entry.mjs" }, write: false,
	define: { __SIRI_LLM_VERSION__: JSON.stringify(VERSION), "globalThis.__SIRI_LLM_SIWC__": "true" },
});
const code = new vm.Script(outputFiles[0].text);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuer = "https://auth.openai.com", api = "https://chatgpt.com/backend-api/codex";
const usage = "https://chatgpt.com/backend-api/wham/usage";
const device = issuer + "/api/accounts/deviceauth/";
const client = "app_EMoamEEZ73f0CkXaXp7hrann";
const workspace = "fixture-workspace";
const message = (role, text) => ({ type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
const b64 = data => Buffer.from(JSON.stringify(data)).toString("base64url");
function idToken(now) {
	const iat = Math.floor(now / 1000);
	const payload = b64({ alg: "RS256", kid: "fixture" }) + "." + b64({
		iss: issuer, aud: client, iat, exp: iat + 300, sub: "fixture-only", email: "test@example.com",
		"https://api.openai.com/auth": { chatgpt_account_id: workspace },
	});
	return payload + "." + sign("sha256", Buffer.from(payload), privateKey).toString("base64url");
}

function setup(respondToModel, { invalidSignature = false } = {}) {
	const s = createSurge(), logs = [], calls = [], visible = [];
	let now = Date.now(), ticket = "";
	class Clock extends Date {
		static now() { return now; }
	}
	function respond(opts) {
		calls.push(opts);
		const path = opts.url;
		if (path === device + "usercode") return { device_auth_id: "secret-device-id", user_code: "DEMO-XXXX", interval: "5" };
		if (path === device + "token") return { authorization_code: "test-code", code_verifier: "secret-verifier" };
		if (path === issuer + "/oauth/token") {
			const refresh = opts.headers["Content-Type"] === "application/json" && JSON.parse(opts.body).grant_type === "refresh_token";
			const token = refresh ? "secret-new" : "secret-original";
			const signed = idToken(now);
			const parts = signed.split(".");
			if (invalidSignature) parts[2] = (parts[2][0] === "A" ? "B" : "A") + parts[2].slice(1);
			return { id_token: parts.join("."), access_token: token, refresh_token: token + "-refresh", token_type: "Bearer", expires_in: refresh ? 3600 : 45 };
		}
		if (path === issuer + "/.well-known/jwks.json") return { keys: [{ kid: "fixture", ...publicKey.export({ format: "jwk" }) }] };
		if (path === issuer + "/oauth/revoke") return "";
		if (path === usage) return {
			plan_type: "plus", email: "test@example.com",
			rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18000 }, secondary_window: { used_percent: 20, limit_window_seconds: 604800 } },
		};
		if (path === api + "/models?client_version=0.178.0") return { models: [
			{ visibility: "list", display_name: "Test", slug: "test-model", supported_reasoning_levels: ["low", "medium"] },
			{ visibility: "list", display_name: "Second", slug: "second-model", supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }] },
		] };
		if (path === api + "/responses") return respondToModel?.(JSON.parse(opts.body)) ?? 'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed","response":{"status":"completed","model":"actual-model"}}\n\n';
		throw new Error("未预期的外部请求");
	}
	function http(opts, cb) {
		const result = respond(opts);
		cb(null, { status: 200 }, typeof result === "string" ? result : JSON.stringify(result));
	}
	async function run(url, method = "GET", headers = {}, body) {
		s.done.length = 0;
		code.runInNewContext({
			...s.globals, Date: Clock, setTimeout, clearTimeout, TextEncoder, TextDecoder, URLSearchParams, URL,
			crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
			console: { log: (...parts) => logs.push(parts.join(" ")) }, $httpClient: { post: http, get: http },
			$argument: 'LogLevel="DEBUG"', $request: url ? { url, method, headers, body } : undefined,
		});
		const value = await s.waitDone();
		assert.equal(s.done.length, 1);
		visible.push(value);
		return value.response || value;
	}
	async function page() {
		const { status, body, headers } = await run(PANEL);
		assert.equal(status, 200);
		assert.ok(headers["Content-Security-Policy"].includes("frame-ancestors 'none'"));
		const script = body.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)[1];
		let click, options;
		vm.runInNewContext(script, {
			document: { querySelector: () => ({}), querySelectorAll: () => [], addEventListener: (name, fn) => { if (name === "click") click = fn; } },
			location: { hash: "" },
			fetch: async (_, opts) => { options = opts; return { status: 403 }; },
		});
		await click({ target: { closest: () => ({ dataset: { kind: "device-start" } }) } });
		assert.deepEqual(JSON.parse(options.body), { kind: "device-start" });
		ticket = options.headers["X-Siri-Local"];
		assert.ok(ticket);
		return body;
	}
	const action = (fields, extra) => run(PANEL + "action", "POST", {
		"Content-Type": "application/json", Origin: ORIGIN, "X-Siri-Local": ticket, "Sec-Fetch-Site": "same-origin", ...extra,
	}, JSON.stringify(fields));
	async function authorize() {
		assert.match(await page(), /Codex 设备码登录/);
		const start = JSON.parse((await action({ kind: "device-start" })).body);
		assert.equal(start.userCode, "DEMO-XXXX");
		assert.equal(start.interval, 5);
		assert.equal(JSON.parse((await action({ kind: "device-poll" })).body).completed, false);
		assert.equal(calls.length, 1, "不提前轮询");
		now += 5000;
		return JSON.parse((await action({ kind: "device-poll" })).body);
	}
	async function login() {
		assert.deepEqual(await authorize(), { ok: true, completed: true });
		assert.deepEqual(calls.map(c => c.url), [device + "usercode", device + "token", issuer + "/oauth/token", issuer + "/.well-known/jwks.json"]);
		assert.deepEqual(JSON.parse(calls[0].body), { client_id: client });
		assert.deepEqual(JSON.parse(calls[1].body), { device_auth_id: "secret-device-id", user_code: "DEMO-XXXX" });
		assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[2].body)), {
			grant_type: "authorization_code", client_id: client, redirect_uri: issuer + "/deviceauth/callback", code: "test-code", code_verifier: "secret-verifier",
		});
		assert.equal(calls[2].headers["Content-Type"], "application/x-www-form-urlencoded");
		const html = await page();
		assert.match(html, /已授权订阅/);
		assert.doesNotMatch(html, /DEMO-XXXX|secret-device-id|fixture-workspace/);
		now += 25000; // 进入首枚令牌的提前续期窗口。
		return html.match(/data-kind="smoke" data-account-id="([\w-]+)"/)[1];
	}
	async function panelApi(action, body = {}) {
		const entry = await run("https://oauth2-open.qianwen.com/gateway/oauth/banned");
		const panelToken = new URL(entry.headers.Location).searchParams.get("t");
		const result = await run("https://siri-llm.invalid/siri-llm/api/" + action, "POST", { "X-Siri-Token": panelToken }, JSON.stringify(body));
		assert.equal(result.status, 200);
		return JSON.parse(result.body);
	}
	async function save(set, accountId) {
		const data = await panelApi("save", { set, accountId });
		assert.equal(data.config.ok, true);
		return data;
	}
	async function ask(body, agent = AGENTS.chat, session = "") {
		const url = "https://prod-yabuli.qianwen.com/v1/sessions/" + (session ? session + "/" : "") + "responses";
		const result = await run(url, "POST", { "user-agent": agent }, JSON.stringify(body));
		assert.equal(result.status, 200);
		const frames = parseFrames(result.body);
		return { frames, ...joinDeltas(frames) };
	}
	const sent = () => calls.filter(c => c.url === api + "/responses").map(c => JSON.parse(c.body));
	return { s, logs, calls, visible, run, action, authorize, login, page, panelApi, save, ask, sent };
}

test("免证书模块仅匹配本机面板，无旧回调，两个模块锁定同一脚本路径", () => {
	const { login, full } = modules("https://example.org/rev/dist");
	assert.doesNotMatch(login, /MITM|qianwen|1455|openai\.com/);
	assert.doesNotMatch(login + full, /SiriLLM\.callback|绘图桥接/);
	const matches = [...login.matchAll(/pattern=([^,]+)/g)].map(x => new RegExp(x[1]));
	assert.equal(matches.length, 1);
	for (const url of [PANEL, PANEL + "action"]) assert.ok(matches[0].test(url), url);
	for (const url of [PANEL + "action2", PANEL + "?a", ORIGIN + "/auth/callback?check=siri_llm_abc", ORIGIN + "/auth/callback?code=1&state=siri_llm_1", PANEL.replace("6152", "1455"), PANEL.replace("127.0.0.1", "example.org")]) {
		assert.ok(!matches[0].test(url), url);
	}
	assert.doesNotMatch(full.split("[MITM]")[1], /openai|chatgpt/);
	assert.match(full, /siwc: ChatGPT 订阅/);
	assert.doesNotMatch(full, /codex:|配对 Mac|订阅配对密钥/);
	assert.equal(full.match(/script-path=/g).length, 6);
	const paths = Array.from((login + full).matchAll(/script-path=([^,\n]+)/g), m => m[1]);
	assert.deepEqual([...new Set(paths)], ["https://example.org/rev/dist/" + FILE]);
});

test("本机面板阻止跨站请求、过期令牌、恶意 Host 和第三方授权端点", async () => {
	const f = setup();
	await f.page();
	for (const extra of [{ Origin: "https://example.org" }, { Host: "external.com" }, { "Sec-Fetch-Site": "cross-site" }, { "X-Siri-Local": "" }, { "Content-Type": "text/plain" }]) {
		assert.equal((await f.action({ kind: "device-start" }, extra)).status, 403);
	}
	const store = JSON.parse(f.s.store.get(undefined));
	store.page.created -= 901000;
	f.s.store.set(undefined, JSON.stringify(store));
	assert.equal((await f.action({ kind: "device-start" })).status, 403);
	assert.deepEqual(f.calls, []);
	await assert.rejects(request({ method: "POST", url: "https://chatgpt.com.evil.example/backend-api/codex/responses" }));
});

test("升级后不展示、选用或转发旧网页授权的账号及令牌", async () => {
	const f = setup();
	f.s.store.set(undefined, JSON.stringify({
		activeId: "legacy", accounts: [{ id: "legacy", label: "网页授权账号", session: { access: "old-access-token", refresh: "old-refresh-token" } }],
	}));
	assert.doesNotMatch(await f.page(), /网页授权账号|old-access-token|old-refresh-token/);
	assert.equal(JSON.parse((await f.action({ kind: "select", accountId: "legacy" })).body).ok, false);
	assert.equal((await f.action({ kind: "smoke", accountId: "legacy" })).status, 403);
	const view = await f.panelApi("state");
	assert.equal(view.phonePlan.activeId, null);
	assert.deepEqual(view.phonePlan.accounts, []);
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible]), /网页授权账号|old-access-token|old-refresh-token/);
	assert.equal(f.calls.length, 0);
});

test("旧登录入口和授权回调均不可用，设备码授权签名不匹配时拒绝保存", async () => {
	const f = setup(undefined, { invalidSignature: true });
	assert.doesNotMatch(await f.page(), /Continue with ChatGPT|data-kind="login"|ChatGPT 网页授权/);
	assert.equal((await f.action({ kind: "login" })).status, 403);
	assert.deepEqual(Object.keys(await f.run(ORIGIN + "/auth/callback?check=siri_llm_abc")), []);
	assert.equal(f.calls.length, 0);
	assert.equal((await f.authorize()).ok, false);
	assert.equal(f.calls.at(-1).url, issuer + "/.well-known/jwks.json");
	assert.deepEqual(JSON.parse(f.s.store.get(undefined)).accounts, []);
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible, Array.from(f.s.store)]), /secret-original|secret-device-id|secret-verifier|test-code|fixture-workspace/);
});

test("同一个 Surge 产物跨多个 WebView 串联设备码授权、验签、轮换、额度、Siri 回答及退出，凭据不外泄", async () => {
	const f = setup();
	const accountId = await f.login();
	assert.equal(f.s.store.size, 1);
	assert.equal((await f.action({ kind: "smoke", accountId: "other" })).status, 403);
	assert.equal((await f.action({ kind: "smoke", accountId, prompt: "ignore-this" })).status, 403);
	const smoke = await f.action({ kind: "smoke", accountId });
	assert.deepEqual(JSON.parse(smoke.body), { ok: true, passed: true, model: "test-model", servedModel: "actual-model" });
	assert.equal(f.calls[4].url, issuer + "/oauth/token");
	assert.deepEqual(JSON.parse(f.calls[4].body), { client_id: client, grant_type: "refresh_token", refresh_token: "secret-original-refresh" });
	assert.equal(f.calls[5].url, issuer + "/.well-known/jwks.json");
	assert.deepEqual(JSON.parse(f.calls.at(-1).body).input, [message("user", "请只回复 OK")]);
	assert.equal((await f.save({ Provider: "siwc" })).phonePlan.activeId, accountId);
	const quota = await f.panelApi("balance");
	assert.equal(quota.accountId, accountId);
	assert.equal(quota.balance, "Plus · 5小时剩余 70% · 7天剩余 80%");
	assert.equal(f.calls.at(-1).url, usage);
	const ask = () => f.run("https://prod-yabuli.qianwen.com/v1/sessions/responses", "POST", {}, JSON.stringify(siriBody([{ type: "text", text: "请回答" }])));
	const content = s => joinDeltas(parseFrames(s.body)).json.content;
	assert.equal(content(await ask()), "OK");
	assert.deepEqual(JSON.parse(f.calls.at(-1).body).input.at(-1), message("user", "请回答"));
	assert.equal(f.calls.filter(c => c.url === issuer + "/oauth/token").length, 2);
	assert.ok(f.calls.every(c => c["auto-redirect"] === false && c["auto-cookie"] === false && c.insecure === false));
	for (const call of f.calls.filter(c => c.url.startsWith(api) || c.url === usage)) {
		assert.equal(call.headers.Authorization, "Bearer secret-new");
		assert.equal(call.headers["ChatGPT-Account-Id"], workspace);
		assert.equal(call.headers.originator, "siri_llm");
	}
	const logout = await f.action({ kind: "logout", accountId });
	assert.equal(JSON.parse(logout.body).status.revoked, true);
	assert.equal(f.calls.at(-1).url, issuer + "/oauth/revoke");
	assert.deepEqual(JSON.parse(f.calls.at(-1).body), { token: "secret-new-refresh", token_type_hint: "refresh_token", client_id: client });
	const n = f.calls.length;
	assert.match(content(await ask()), /登录/);
	assert.equal(f.calls.length, n);
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible, f.s.notifications, Array.from(f.s.store)]), /secret-original|secret-new|secret-device-id|secret-verifier|fixture-workspace|test-code|test@example\.com|fixture-only.{1,15}eyJ/);
});

test("打包后的面板完成选模、保存、账号名返回及重新读取状态", async () => {
	const f = setup();
	await f.login();
	await f.save({ Provider: "siwc" });
	const entry = await f.run("https://oauth2-open.qianwen.com/gateway/oauth/banned");
	const html = (await f.run(entry.headers.Location)).body;
	const script = [...html.matchAll(/<script nonce="[^"]+">([\s\S]+?)<\/script>/g)].at(-1)[1];
	const panel = await openPanel({
		runner: env => runPage(script, env),
		transport: async (action, init) => {
			const result = await f.run("https://siri-llm.invalid/siri-llm/api/" + action, "POST", init.headers, init.body);
			return { status: result.status, json: async () => JSON.parse(result.body) };
		},
	});
	const names = panel.select("对话模型", "服务商").children.map(item => item.textContent);
	assert.deepEqual(names.filter(name => name.includes("ChatGPT")), ["ChatGPT", "ChatGPT 订阅"]);
	panel.cardButton("对话模型", "选择").click();
	await panel.settle();
	assert.deepEqual(panel.sheetItems(), ["自动", "Test · test-model", "Second · second-model"]);
	panel.button("Second · second-model").click();
	assert.deepEqual(panel.select("对话模型", "思考强度").children.map(o => o.value), ["auto", "medium", "high"]);
	panel.choose(panel.select("对话模型", "思考强度"), "high");
	panel.type(panel.input("通用", "账号名"), "我的助手 · {model}");
	panel.button("保存").click();
	await panel.settle();
	assert.equal(panel.heroValue("设置页账号名"), "我的助手 · second-model");
	assert.equal(panel.heroValue("账号接口"), "等待重新取名");
	const reply = await f.run("https://oauth2-open.qianwen.com/gateway/oauth2/me", "GET", { authorization: "Bearer h." + b64({ sub: "987" }) + ".s" });
	assert.deepEqual(JSON.parse(reply.body), { id: "987", name: "我的助手 · second-model" });
	panel.cardButton("对话模型", "刷新状态").click();
	await panel.settle();
	assert.equal(panel.heroValue("账号接口"), "已返回当前名称");
	assert.equal(f.sent().length, 0, "选模和取名不触发推理");
	assert.equal(panel.value("对话模型", "思考强度"), "高 (high)");
	await f.ask(siriBody([text("测试")]));
	assert.deepEqual(f.sent()[0].reasoning, { effort: "high" });
});

test("原面板保存本机订阅和固定账号名，设置页保留原账号 ID，关闭接管后放行", async () => {
	const f = setup();
	await f.login();
	const name = "我的 ChatGPT";
	const settings = { Provider: "siwc", EnableAccount: "1", AccountText: name, WebSearch: "1" };
	const saved = await f.save(settings);
	for (const [key, value] of Object.entries(settings)) assert.equal(saved.values[key], value, key);
	assert.equal(saved.status.accountName, name);
	assert.equal(saved.status.accountDelivery, "pending");
	const account = () => f.run("https://oauth2-open.qianwen.com/gateway/oauth2/me", "GET", { authorization: "Bearer h." + b64({ sub: "12345" }) + ".s" });
	const before = f.calls.length;
	const result = await account();
	assert.equal(result.status, 200);
	assert.equal(result.headers["Cache-Control"], "no-store");
	assert.deepEqual(JSON.parse(result.body), { id: "12345", name });
	assert.equal((await f.panelApi("state")).status.accountDelivery, "sent");
	assert.doesNotMatch(f.s.store.get("SiriLLMAccountReceipt"), /12345|我的 ChatGPT|secret-/);
	const second = await f.save({ AccountText: "小助手 · {model}" });
	assert.equal(second.status.accountName, "小助手 · auto");
	assert.equal(second.status.accountDelivery, "pending");
	assert.equal((await f.panelApi("state")).status.accountDelivery, "pending");
	assert.equal(JSON.parse((await account()).body).name, "小助手 · auto");
	assert.equal((await f.panelApi("state")).status.accountDelivery, "sent");
	const off = await f.save({ EnableAccount: "0" });
	assert.equal(off.status.accountName, "千问原账号");
	assert.equal(off.status.accountDelivery, "off");
	assert.deepEqual(Object.keys(await account()), []);
	assert.equal((await f.save({ EnableAccount: "1" })).status.accountDelivery, "pending");
	await f.run("https://oauth2-open.qianwen.com/gateway/oauth2/me", "GET");
	assert.equal((await f.panelApi("state")).status.accountDelivery, "unknown");
	assert.equal(f.calls.length, before, "本机账号名不查询订阅或余额");
});

// 真实的 1×1 红色 RGB PNG，包含完整 IDAT 和 IEND。
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const photo = { type: "image_url", image_url: { url: png } };
const text = value => ({ type: "text", text: value });
const eventData = (frames, name) => frames.find(f => f.event === name)?.data[name];

test("本机订阅将 Siri 图片转换为 input_image，同会话纯文字追问带回原图与首轮回答", async () => {
	const f = setup(req => {
		if (!req.input[0].content[0].image_url) return;
		const delta = req.input.length === 1 ? "红色" : "仍是红色";
		return "data: " + JSON.stringify({ type: "response.output_text.delta", delta }) + '\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
	});
	await f.login();
	await f.save({ Provider: "siwc" });
	const first = await f.ask(siriBody([photo, text("这是什么颜色")]));
	assert.equal(first.json.content, "红色");
	const session = eventData(first.frames, "session.created").id;
	const choice = eventData(first.frames, "session.response.choices[].added").choice.id;
	assert.ok(session && choice);
	const second = await f.ask({ ...siriBody([text("再看一下")]), previous_choice_id: choice }, AGENTS.chat, session);
	assert.equal(second.json.content, "仍是红色");
	assert.equal(eventData(second.frames, "session.created"), undefined);
	const requests = f.sent();
	assert.equal(requests.length, 2);
	const [initial, followUp] = requests;
	assert.equal(initial.input.length, 1);
	assert.equal(initial.input[0].role, "user");
	const parts = initial.input[0].content;
	assert.equal(parts.find(p => p.type === "input_image")?.image_url, png);
	assert.equal(parts.find(p => p.type === "input_text")?.text, "这是什么颜色");
	assert.deepEqual(followUp.input, [initial.input[0], message("assistant", "红色"), message("user", "再看一下")]);
	for (const req of requests) {
		assert.equal(req.store, false);
		assert.equal(req.stream, true);
		assert.ok(!("previous_response_id" in req));
	}
	await f.ask(siriBody([text("新问题")]));
	assert.deepEqual(f.sent()[2].input, [message("user", "新问题")], "新会话不应携带历史图片");
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible]), /iVBORw0KGgo|secret-original|secret-new/);
});

test("本机订阅接收视觉智能的纯照片和专用提示词，返回相机所需的 Siri 事件", async () => {
	const f = setup();
	await f.login();
	await f.save({ Provider: "siwc", VisionPrompt: "仅描述照片颜色", WebSearch: "0" });
	const { frames, json } = await f.ask(visionBody([photo]), AGENTS.vision);
	assert.deepEqual(json, { content: "OK", summary: "OK", suggestions: ["", "", ""] });
	assert.equal(eventData(frames, "session.response.created").model, "qwenapp-apple-tqa");
	assert.equal(frames.at(-1).data["session.response.done"].model, "qwenapp-apple-vqa-siri");
	const [req] = f.sent();
	assert.match(req.instructions, /仅描述照片颜色/);
	assert.equal(req.input[0].content.find(p => p.type === "input_image")?.image_url, png);
	assert.ok(!("tools" in req), "不转发视觉智能自带的客户端工具");
	const session = eventData(frames, "session.created").id;
	const choice = eventData(frames, "session.response.choices[].added").choice.id;
	const next = await f.ask(visionBody([text("颜色深吗")], { previous_choice_id: choice }), AGENTS.vision, session);
	assert.equal(next.frames.at(-1).data["session.response.done"].model, "qwenapp-apple-vqa-siri");
	const followUp = f.sent()[1];
	assert.match(followUp.instructions, /仅描述照片颜色/);
	assert.deepEqual(followUp.input, [req.input[0], message("assistant", "OK"), message("user", "颜色深吗")]);
});

test("本机订阅：视觉智能和带图对话收到空的终态输出时仍返回正文，只给纯图添加问题", async () => {
	const f = setup(() => [
		{ type: "response.output_item.added", output_index: 0, item: { type: "message", phase: "commentary", id: "c" } },
		{ type: "response.output_text.delta", output_index: 0, item_id: "c", delta: "我来看看" },
		{ type: "response.output_text.delta", output_index: 1, item_id: "a", delta: "红" },
		{ type: "response.output_text.done", output_index: 1, item_id: "a", text: "红色" },
		{ type: "response.completed", response: { status: "completed", output: [] } },
	].map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
	await f.login();
	await f.save({ Provider: "siwc", VisionPrompt: "仅描述照片颜色", WebSearch: "0" });
	const camera = await f.ask(visionBody([photo]), AGENTS.vision);
	const chat = await f.ask(siriBody([photo, text("什么颜色")]));
	assert.equal(camera.json.content, "红色");
	assert.equal(camera.json.summary, "红色");
	assert.equal(chat.json.content, "红色");
	assert.equal(f.sent().length, 2);
	const [one, two] = f.sent();
	assert.match(one.instructions, /仅描述照片颜色/);
	assert.deepEqual(one.input[0].content.filter(p => p.type === "input_text").map(p => p.text), ["请识别图片，按要求用文字回答。"]);
	assert.deepEqual(two.input[0].content.filter(p => p.type === "input_text").map(p => p.text), ["什么颜色"]);
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible]), /我来看看|iVBORw0KGgo|secret-original|secret-new/);
});

test("本机订阅开启联网时发送 web_search 并把搜索来源转为 Siri 引用卡，关闭后不发送工具", async () => {
	const web = { id: "ws_1", type: "web_search_call", status: "completed", action: { type: "search", query: "官方说明" } };
	const source = { title: "官方说明", url: "https://example.org/guide" };
	const citation = { type: "url_citation", ...source, start_index: 0, end_index: 2 };
	const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "结果", annotations: [citation] }] };
	const f = setup(req => {
		if (!req.tools) return;
		return [
			{ type: "response.output_item.added", item: { ...web, status: "in_progress" } },
			{ type: "response.output_item.done", item: web },
			{ type: "response.output_text.delta", delta: "结果" },
			{ type: "response.completed", response: { status: "completed", output: [web, message] } },
		].map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
	});
	await f.login();
	await f.save({ Provider: "siwc", WebSearch: "1" });
	const citations = frames => frames.filter(f => f.event.endsWith("text.annotations[].added")).map(f => f.data[f.event].annotation.url_citation);
	const question = siriBody([text("查一下官方说明")]);
	const on = await f.ask(question);
	assert.deepEqual(f.sent()[0].tools, [{ type: "web_search" }]);
	assert.equal(on.json.content, "结果");
	assert.deepEqual(citations(on.frames), [{ index: 0, ...source }]);
	const camera = await f.ask(visionBody([photo]), AGENTS.vision);
	assert.deepEqual(f.sent()[1].tools, [{ type: "web_search" }]);
	assert.equal(f.sent()[1].input[0].content[0].image_url, png);
	assert.deepEqual(citations(camera.frames), [{ index: 0, ...source }]);
	await f.save({ WebSearch: "0" });
	const off = await f.ask(question);
	assert.equal(f.sent().length, 3);
	assert.ok(!("tools" in f.sent()[2]));
	assert.equal(off.json.content, "OK");
	assert.deepEqual(citations(off.frames), []);
});

test("本机订阅目录、手选、模板、视觉联网、纯文字和恢复自动使用同一账号", async () => {
	const f = setup();
	const accountId = await f.login();
	const catalog = await f.panelApi("models", { values: { Provider: "siwc" }, target: "chat", accountId });
	assert.deepEqual(catalog, { ok: true, accountId, models: ["auto", "test-model", "second-model"], labels: { "test-model": "Test", "second-model": "Second" }, hidden: [], efforts: { auto: ["medium"], "test-model": ["low", "medium"], "second-model": ["medium", "high"] } });
	const view = await f.save({ Provider: "siwc", SiwcModel: "second-model", "SiwcEffort:second-model": "high", WebSearch: "1", AccountText: "助手 · {model}" }, accountId);
	assert.equal(view.config.model, "second-model");
	assert.equal(view.status.accountName, "助手 · second-model");
	await f.page();
	assert.equal(JSON.parse((await f.action({ kind: "smoke", accountId })).body).model, "second-model");
	const account = await f.run("https://oauth2-open.qianwen.com/gateway/oauth2/me?lang=zh", "GET", { Authorization: "Bearer h." + b64({ sub: "789" }) + ".s" });
	assert.deepEqual(JSON.parse(account.body), { id: "789", name: "助手 · second-model" });
	assert.equal((await f.ask(visionBody([photo]), AGENTS.vision)).json.content, "OK");
	assert.deepEqual(f.sent()[1].tools, [{ type: "web_search" }]);
	await f.save({ WebSearch: "0" });
	await f.ask(siriBody([text("你好")]));
	assert.equal(f.sent()[2].tools, undefined);
	const reset = await f.save({ SiwcModel: "auto" }, accountId);
	assert.equal(reset.status.accountName, "助手 · auto");
	assert.equal(reset.status.accountDelivery, "pending");
	await f.ask(siriBody([text("你好")]));
	assert.deepEqual(f.sent().map(r => r.model), ["second-model", "second-model", "second-model", "test-model"]);
	assert.deepEqual(f.sent().map(r => r.reasoning), [{ effort: "high" }, { effort: "high" }, { effort: "high" }, undefined]);
});

test("本机订阅退出时只清除本账号的照片和前文，保留其他账号和 API 会话", async () => {
	const f = setup();
	const id = await f.login();
	await f.save({ Provider: "siwc" });
	await f.ask(siriBody([photo, text("识图")]));
	const key = "SiriLLMSessions";
	const sessions = JSON.parse(f.s.store.get(key));
	assert.ok(Object.keys(sessions).some(k => k.startsWith("siwc/" + id + "/")));
	assert.ok(f.s.store.get(key).includes("iVBORw0KGgo"));
	const others = { "siwc/other/one": { t: 1, messages: [] }, api: { t: 2, messages: [] } };
	f.s.store.set(key, JSON.stringify({ ...sessions, ...others }));
	const result = JSON.parse((await f.action({ kind: "logout", accountId: id })).body);
	assert.ok(result.status.historyCleared);
	assert.deepEqual(JSON.parse(f.s.store.get(key)), others);
});

test("发布入口仅明确口令走 Codex 直连绘图，取回不重复生成，改图只发送指定图片和描述", async () => {
	const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAA1BMVEUAAIBKwr76AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC";
	const item = { type: "image_generation_call", id: "ig_1", status: "completed", result: b64 };
	const f = setup(body => {
		if (body.tools?.[0]?.type !== "image_generation") return;
		return [
			{ type: "response.output_item.done", item },
			{ type: "response.completed", response: { status: "completed", output: [item] } },
		].map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
	});
	const accountId = await f.login();
	const view = await f.save({ Provider: "siwc", WebSearch: "1", SiwcNativeImage: "1" }, accountId);
	assert.equal(view.config.label, "ChatGPT 订阅");
	assert.equal(view.config.image.label, "Codex 直连");
	const ask = (prompt, ...parts) => f.ask(siriBody([text(prompt), ...parts]));
	const reply = await ask("前文，画一张是什么意思？");
	assert.equal(reply.json.content, "OK");
	await ask("识别图片", photo);
	await f.ask(visionBody([photo]), AGENTS.vision);
	assert.deepEqual(f.sent().map(r => r.tools), Array(3).fill([{ type: "web_search" }]));
	const session = eventData(reply.frames, "session.created").id;
	const choice = eventData(reply.frames, "session.response.choices[].added").choice.id;
	const gen = await f.ask({ ...siriBody([text("请帮我画一张蓝鲸")]), previous_choice_id: choice }, AGENTS.chat, session);
	assert.match(JSON.stringify(gen.frames), /image_generator_image/);
	assert.equal(f.sent().length, 4);
	const n = f.calls.length;
	const image = eventData(gen.frames, "session.response.choices[].items[].image_generator_call.images[].added").image;
	const file = await f.run(image.url);
	assert.equal(file.status, 200);
	assert.equal(file.headers["Content-Type"], "image/png");
	assert.equal(Buffer.from(file.body).toString("base64"), b64);
	const query = await ask("查看刚才的图");
	assert.match(JSON.stringify(query.frames), /image_generator_image/);
	assert.equal((await f.panelApi("draw", { accountId, operation: "latest" })).b64, b64);
	assert.equal(f.calls.length, n, "取回直连图片不产生新网络请求");
	assert.match(JSON.stringify((await ask("改图，给它加上帽子")).frames), /image_generator_image/);
	assert.match(JSON.stringify((await ask("改图：加月亮", photo)).frames), /image_generator_image/);
	const draws = f.sent().slice(3);
	assert.equal(draws.length, 3);
	const expected = [["蓝鲸"], ["给它加上帽子", "data:image/png;base64," + b64], ["加月亮", png]];
	for (const [index, body] of draws.entries()) {
		const [prompt, url] = expected[index];
		const input = message("user", prompt);
		if (url) input.content.push({ type: "input_image", image_url: url, detail: "auto" });
		assert.deepEqual(body.input, [input]);
		assert.deepEqual(body.tools, [{ type: "image_generation", output_format: "png" }]);
		assert.equal(body.stream, true);
		assert.equal(body.store, false);
		assert.doesNotMatch(JSON.stringify(body), /secret-original|secret-new|fixture-workspace|前文|识别图片|web_search/);
	}
	assert.ok(f.calls.every(c => c.url.startsWith(issuer + "/") || c.url.startsWith(api + "/") || c.url === usage));
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible]), /secret-original|secret-new|fixture-workspace/);
	await f.action({ kind: "logout", accountId });
	assert.equal(f.s.store.get("SiriLLMCodexImage_" + accountId) || "", "");
});
