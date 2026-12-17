import assert from "node:assert/strict";
import { test } from "node:test";
import { createInference } from "../src/siwc/inference.mjs";

const token = "access-token-must-never-appear";
const rotated = token + "-new";
const privateText = "私密的用户文字";
const secret = token + privateText;
const question = { messages: [{ role: "user", parts: [{ type: "text", text: privateText }] }] };
const row = (slug, display_name = slug) => ({ visibility: "list", slug, display_name });
const ok = body => ({ status: 200, body });
const models = (...rows) => ok(JSON.stringify({ models: rows }));
const catalog = models(row("model-A", "甲"), row("model-B", "乙"));
const delta = text => ({ type: "response.output_text.delta", delta: text });
const complete = { type: "response.completed", response: { status: "completed" } };
const sse = (...events) => ok(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
const answer = sse(delta("好的"), complete);

// 仅注入内存授权和传输函数，测试不调用外部服务。
function setup(...queue) {
	const calls = [], accesses = [];
	const session = { activeId: "first" };
	const api = createInference({
		auth: {
			status: () => session,
			async access(options) {
				accesses.push(options);
				return options.force ? rotated : token;
			},
		},
		async request(options) {
			calls.push(options);
			const next = queue.shift();
			return typeof next === "function" ? next(session) : next;
		},
	});
	return { ...api, calls, accesses, session };
}

test("订阅直连：列表只返回可展示的有效型号，保留账号目录顺序，过滤重复和无关字段", async () => {
	const api = setup(models(null, { ...row("hidden"), visibility: "hide" }, row(""), row("bad slug"), { slug: "private" }, { ...row("beta", "乙"), extra: 123 }, row("alpha"), row("beta")));
	assert.deepEqual(await api.listModels(), [{ slug: "beta", display_name: "乙" }, { slug: "alpha", display_name: "alpha" }]);
	assert.equal(api.calls.length, 1);
	assert.equal(api.calls[0].url, "https://api.openai.com/v1/models");
	assert.equal(api.calls[0].method, "GET");
	assert.equal(api.calls[0].body, undefined);
	for (const reply of [ok("not json"), ok('{"data":[]}'), models(), models({ ...row("only"), visibility: "hidden" })]) {
		await assert.rejects(setup(reply).listModels(), /模型/);
	}
});

test("订阅直连：auto 使用首个可见型号，撰写和追问保留文字上下文，不发送供应商扩展或本地时间", async () => {
	const api = setup(catalog, answer);
	const messages = [
		...question.messages,
		{ role: "assistant", parts: [{ type: "text", text: "好的" }] },
		{ role: "user", parts: [{ type: "text", text: "改成" }, { type: "text", text: "短句" }] },
	];
	const system = "写作指令";
	const result = await api.ask({ model: "auto", system, messages, max_output_tokens: 10, temperature: 0, previous_response_id: "old", tools: [], timeout: 19 });
	assert.deepEqual(result, { text: "好的", toolCalls: [], model: "model-A" });
	assert.equal(api.calls.length, 2);
	const post = api.calls[1];
	assert.equal(post.url, "https://api.openai.com/v1/responses");
	assert.equal(post.method, "POST");
	assert.equal(post.headers.Accept, "text/event-stream");
	assert.equal(post.headers["Content-Type"], "application/json");
	assert.deepEqual(JSON.parse(post.body), {
		input: [{ role: "user", content: privateText }, { role: "assistant", content: "好的" }, { role: "user", content: "改成\n短句" }],
		instructions: system, store: false, stream: true, model: "model-A",
	});
	for (const call of api.calls) {
		assert.ok(call.timeout <= 19 && call.timeout > 0);
		assert.equal(call.headers.Authorization, "Bearer " + token);
		assert.equal(call["auto-redirect"], false);
		assert.equal(call["auto-cookie"], false);
		assert.equal(call.redirection, false);
	}
});

test("订阅直连：指定型号先核对目录，每次检查当前账号，不把历史模型沿用到另一个账号", async () => {
	const api = setup(catalog, answer, models(row("other")));
	assert.equal((await api.ask({ ...question, model: "model-B" })).model, "model-B");
	api.session.activeId = "second";
	await assert.rejects(api.ask({ ...question, model: "model-A" }), /所选模型/);
	assert.equal(api.calls.length, 3);
	assert.deepEqual(api.accesses.map(a => a.accountId), ["first", "second"]);
});

test("订阅直连：收到 401 只强制刷新一次，并用新令牌重新获取目录", async () => {
	const unauthorized = { status: 401, body: secret };
	const api = setup(catalog, unauthorized, models(row("model-C")), answer);
	assert.equal((await api.ask(question)).model, "model-C");
	assert.deepEqual(api.accesses, [{ accountId: "first" }, { accountId: "first", force: true, previousToken: token }]);
	assert.deepEqual(api.calls.map(c => c.headers.Authorization), [token, token, rotated, rotated].map(t => "Bearer " + t));
	const denied = setup(unauthorized, unauthorized);
	await assert.rejects(denied.ask(question), /授权/);
	assert.equal(denied.calls.length, 2);
	const changed = setup(catalog, unauthorized, models(row("model-C")));
	await assert.rejects(changed.ask({ ...question, model: "model-A" }), /所选模型/);
	assert.equal(changed.calls.length, 3);
});

test("订阅直连：模型查询时退出、切号、刷新时变更账号均拒绝发送问题", async () => {
	for (const nextId of [null, "second"]) {
		const api = setup(session => {
			session.activeId = nextId;
			return catalog;
		});
		await assert.rejects(api.ask(question), /切换或退出/);
		assert.equal(api.calls.length, 1);
	}
	let id = "first", calls = 0;
	const api = createInference({
		auth: { status: () => ({ activeId: id }), access({ force }) { if (force) id = "second"; return token; } },
		request: () => { calls++; return { status: 401 }; },
	});
	await assert.rejects(api.ask(question), /切换或退出/);
	assert.equal(calls, 1);
});

test("订阅直连：解析 CRLF、心跳、多行数据和终态，绝不重复拼接或把推理说明当回答", async () => {
	const stream = "\uFEFF: keepalive\r\n\r\nevent: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\r\ndata: \"delta\":\"回答\"}\r\n\r\ndata: " + JSON.stringify(complete) + "\r\n\r\ndata: [DONE]\r\n\r\n";
	assert.equal((await setup(catalog, ok(stream)).ask(question)).text, "回答");
	const output = [
		{ type: "reasoning", summary: [privateText] },
		{ type: "message", phase: "commentary", content: [{ type: "output_text", text: "正在思考" }] },
		{ type: "message", content: [{ type: "output_text", text: "回答" }, { type: "output_text", text: "完毕" }] },
	];
	const finish = { ...complete, response: { status: "completed", output } };
	for (const result of [sse(finish), sse(delta("重复分片"), finish)]) {
		assert.equal((await setup(catalog, result).ask(question)).text, "回答完毕");
	}
});

test("订阅直连：断流、服务端失败、未完成、空回答、事件矛盾、返回工具均拒绝", async () => {
	const first = delta("半句");
	for (const result of [
		sse(first), sse(first, { type: "response.incomplete" }), sse(first, { type: "response.failed" }),
		sse(first, { type: "error" }), sse(first, { type: "response.output_item.added", item: { type: "function_call" } }, complete), sse(complete), sse(first, complete, first), sse(first, complete, complete),
		sse(first, { ...complete, response: { status: "incomplete" } }), sse(first, { ...complete, response: { output: [{ type: "tool_call" }] } }),
		ok("data: [DONE]\n\n"), ok("data: bad json\n\n"), ok("event: response.failed\ndata: " + JSON.stringify(complete)),
		ok(JSON.stringify(complete)), sse(delta(token), complete), ok("event: error\n\n" + answer.body),
	]) {
		const api = setup(catalog, result);
		await assert.rejects(api.ask(question), err => !err.message.includes("半句") && !err.message.includes(token));
		assert.equal(api.calls.length, 2);
	}
});

test("订阅直连：用量不足与暂时不可查分别提示，错误体、网络异常和令牌不出现在输出中", async () => {
	for (const [code, match] of [
		["subscription_sharing_usage_limit_exceeded", /使用限制/],
		["subscription_sharing_usage_unavailable", /无法核对/],
		["subscription_sharing_user_not_eligible", /不允许/],
	]) {
		const error = { code, message: secret };
		for (const response of [
			{ status: 429, body: JSON.stringify({ error }) },
			sse(delta("半句"), { type: "response.failed", response: { error } }),
			sse({ type: "error", code, message: secret }),
		]) {
			const api = setup(catalog, response);
			await assert.rejects(api.ask(question), err => match.test(err.message) && !err.message.includes(secret));
			assert.equal(api.calls.length, 2);
		}
	}
	for (const failure of [() => { throw new Error(secret); }, { status: 403, body: secret }, { status: 503, body: secret }, { status: 302, body: secret }]) {
		const api = setup(catalog, failure);
		await assert.rejects(api.ask(question), err => !err.message.includes(privateText) && !err.message.includes(token));
		assert.equal(api.calls.length, 2);
	}
});

test("订阅直连：无效消息、照片、工具、过期预算不发出任何请求", async () => {
	const api = setup();
	for (const messages of [[], [{ role: "system", parts: [] }], [{ role: "user", parts: [] }], [{ role: "user", parts: [{ type: "image", data: "private" }] }], [{ role: "user", parts: [{ type: "tool_call" }] }]]) {
		await assert.rejects(api.ask({ messages }));
	}
	await assert.rejects(api.ask({ ...question, timeout: 0 }), /超时/);
	assert.equal(api.calls.length, 0);
});

test("订阅直连：续期和授权失败安全提示，不透传内部错误，不请求推理接口", async () => {
	let count = 0;
	for (const [code, match] of [["AUTH_NETWORK", /稍后重试/], ["AUTH_BUSY", /稍后重试/], ["PLAN_DISABLED", /授权使用订阅额度/], ["SIGN_IN_REQUIRED", /登录/]]) {
		const api = createInference({
			auth: { access() { throw Object.assign(new Error(secret), { code }); } },
			request: () => count++,
		});
		await assert.rejects(api.ask(question), err => match.test(err.message) && !err.message.includes(secret));
	}
	assert.equal(count, 0);
});
