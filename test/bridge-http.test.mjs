import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import "./surge-global.mjs";
import { createBridge } from "../bridge/http.mjs";
import { buildRequest, parseResponse } from "../src/llm.mjs";
import { buildModelsRequest, parseModels } from "../src/models.mjs";

const key = "A".repeat(43);
const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json; charset=UTF-8" };
const user = { role: "user", content: "你好" };
const body = { model: "auto", stream: false, messages: [user] };
const chat = "/v1/chat/completions";

async function start(t, ask, timeoutMs) {
	const server = createBridge({ key, ask, timeoutMs });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	return `http://127.0.0.1:${server.address().port}`;
}

const post = (base, data = body, extra = {}) => fetch(base + chat, { method: "POST", headers, body: JSON.stringify(data), ...extra });

test("订阅桥接：沿用真实的模型列表与问答编解码，保留多轮文字和系统提示", async t => {
	let received;
	const base = await start(t, async messages => {
		received = messages;
		return "你好，世界";
	});
	const cfg = { baseURL: base + "/v1", key, format: "openai", model: "auto", maxTokens: 50 };
	const list = buildModelsRequest(cfg);
	const models = await fetch(list.url, { headers: list.headers });
	assert.deepEqual(parseModels(models.status, await models.text()), ["auto"]);
	assert.equal(received, undefined);
	const req = buildRequest(cfg, "请用中文回答", ["你好", "嗨", "再说一次"].map((text, i) => ({ role: i === 1 ? "assistant" : "user", parts: [{ type: "text", text }] })));
	const res = await fetch(req.url, { method: "POST", headers: req.headers, body: req.body });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	assert.deepEqual(received, JSON.parse(req.body).messages);
	assert.equal(parseResponse(res.status, await res.text()).text, "你好，世界");
	const blocks = [{ type: "text", text: "甲" }, { type: "text", text: "乙" }];
	assert.equal((await post(base, { ...body, messages: [{ role: "developer", content: "简洁" }, { role: "user", content: blocks }] })).status, 200);
	assert.deepEqual(received, [{ role: "developer", content: "简洁" }, { role: "user", content: "甲\n乙" }]);
});

test("订阅桥接：拒绝无效密钥、重复认证、浏览器访问和未开放接口", async t => {
	let calls = 0;
	for (const invalid of ["weak", "sk-" + "A".repeat(40)]) assert.throws(() => createBridge({ key: invalid, ask: () => {} }), /密钥/);
	const base = await start(t, () => ++calls);
	for (const authorization of ["", key, "Bearer invalid", "Bearer " + "B".repeat(43)]) {
		assert.equal((await post(base, body, { headers: { ...headers, Authorization: authorization } })).status, 401);
	}
	assert.equal((await fetch(base + "/v1/models")).status, 401);
	const req = request(base + "/v1/models", { headers: { Authorization: [headers.Authorization, headers.Authorization] } });
	req.end();
	const [response] = await once(req, "response");
	response.resume();
	assert.equal(response.statusCode, 401);
	for (const extra of [{ Origin: "null" }, { Origin: "https://example.org" }, { "Sec-Fetch-Site": "cross-site" }]) {
		const res = await post(base, body, { headers: { ...headers, ...extra } });
		assert.equal(res.status, 403);
		assert.equal(res.headers.has("access-control-allow-origin"), false);
	}
	for (const path of [chat, "/v1/models?key=" + key, "/v1/responses", "/health"]) {
		const res = await fetch(base + path, { headers });
		assert.equal(res.status, 404);
		assert.ok(!(await res.text()).includes(key));
	}
	assert.equal(calls, 0);
});

test("订阅桥接：限制字节、条数、媒体、工具和参数，不将错误输入交给模型", async t => {
	let calls = 0;
	const base = await start(t, () => ++calls);
	assert.equal((await post(base, body, { headers: { ...headers, "Content-Type": "text/plain" } })).status, 415);
	for (const bad of ["{", Uint8Array.of(255), "null", "{}"]) assert.equal((await post(base, body, { body: bad })).status, 400);
	for (const patch of [
		{ stream: true }, { model: "other" }, { max_tokens: "0" }, { tools: [{}] }, { functions: [{}] }, { audio: {} }, { messages: [] },
		{ messages: Array(81).fill(user) }, { messages: [{ ...user, role: "tool" }, user] }, { messages: [{ ...user, tool_calls: [] }] },
		{ messages: [{ ...user, content: "  " }] }, { messages: [{ ...user, content: [{ type: "image_url", image_url: {} }] }] },
		{ messages: [{ ...user, content: [{ type: "text", text: "hi", audio: {} }] }] },
	]) assert.equal((await post(base, { ...body, ...patch })).status, 400);
	const oversized = { ...body, messages: [{ ...user, content: "好".repeat(45_000) }] };
	assert.equal((await post(base, oversized)).status, 413);
	// 不带 Content-Length 也要逐块计数。
	const req = request(base + chat, { method: "POST", headers });
	req.write(JSON.stringify(oversized));
	req.end();
	const [response] = await once(req, "response");
	response.resume();
	assert.equal(response.statusCode, 413);
	assert.equal(calls, 0);
});

test("订阅桥接：只返回已知错误分类，不泄露后端错误、密钥或提示词", async t => {
	let code;
	const base = await start(t, async () => {
		if (code === "EMPTY_REPLY") return "  ";
		throw Object.assign(new Error(key + user.content), { code });
	});
	for (const [cause, status] of [["SIGN_IN_REQUIRED", 401], ["QUOTA", 429], ["TIMEOUT", 504], ["UNAVAILABLE", 502], ["EMPTY_REPLY", 502], ["constructor", 502]]) {
		code = cause;
		const res = await post(base);
		assert.equal(res.status, status);
		const data = await res.json();
		assert.equal(data.error.code, cause === "constructor" ? "BACKEND_ERROR" : cause);
		assert.ok(!JSON.stringify(data).includes(key) && !JSON.stringify(data).includes(user.content));
	}
});

test("订阅桥接：超时主动取消并允许后续请求", { timeout: 4000 }, async t => {
	let first;
	const base = await start(t, async (_, { signal }) => {
		if (first) return "第二次成功";
		first = signal;
		await once(signal, "abort");
		throw new Error("取消");
	}, 30);
	const res = await post(base);
	assert.equal(res.status, 504);
	assert.equal((await res.json()).error.code, "TIMEOUT");
	assert.ok(first.aborted);
	assert.equal((await post(base)).status, 200);
});

test("订阅桥接：串行限制，已断开的客户端会取消生成", { timeout: 4000 }, async t => {
	let started;
	const ready = new Promise(resolve => { started = resolve; });
	const base = await start(t, async (_, { signal }) => {
		started(signal);
		await once(signal, "abort");
		return "未送达";
	});
	const controller = new AbortController();
	const first = post(base, body, { signal: controller.signal });
	const signal = await ready;
	const concurrent = await post(base);
	assert.equal(concurrent.status, 429);
	assert.equal((await concurrent.json()).error.code, "BUSY");
	const cancelled = once(signal, "abort");
	controller.abort();
	await assert.rejects(first, { name: "AbortError" });
	await cancelled;
	assert.ok(signal.aborted);
});
