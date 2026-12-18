import assert from "node:assert/strict";
import { test } from "node:test";
import { setInput, surge } from "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { run } from "../src/main.mjs";
import { saveSettings } from "../src/settings.mjs";
import { readState } from "../src/state.mjs";
import { createInference } from "../src/siwc/inference.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { testModel } from "../src/test-model.mjs";
import { argString, composeBody, joinDeltas, parseFrames, siriBody, visionBody } from "./helpers.mjs";

const selected = "gpt-6.2-sol";
const reported = "gpt-6.2-sol-2026-12-01";
const user = text => ({ role: "user", parts: [{ type: "text", text }] });
const photo = { type: "image", mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAA1BMVEUAAIBKwr76AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC" };
const catalog = { models: [
	{ slug: "internal", visibility: "hide" },
	{ slug: selected, visibility: "list", input_modalities: ["text", "image"], supported_reasoning_levels: [{ effort: "high" }] },
] };
const ok = body => ({ status: 200, body: typeof body === "string" ? body : JSON.stringify(body) });
const event = item => "data: " + JSON.stringify(item) + "\n\n";
const response = (model, text = "已收到") => event({ type: "response.output_text.done", text }) + event({ type: "response.completed", response: { status: "completed", model, output: [] } });
const question = { messages: [user("第一问")] };

function setup(kind, ...queue) {
	const state = { activeId: "first", accounts: [{ id: "first", enabled: true, signedIn: true, kind }] };
	const calls = [], access = [];
	const auth = { status: () => state, access(o) { access.push({ kind: "siwc", ...o }); return "original-token"; } };
	const codex = { access(o) {
		access.push({ kind: "codex", ...o });
		return o.force ? { token: "second-token", accountId: "second-workspace" } : { token: "first-token", accountId: "first-workspace" };
	} };
	const api = createInference({ auth, codex, request(opts) {
		calls.push(opts);
		const item = queue.shift();
		return typeof item === "function" ? item(state) : item;
	} });
	return { ...api, status: auth.status, calls, access };
}

test("订阅模型显示只采信上游返回的有效标识，终态优先，未返回时不冒充实际模型", async () => {
	const start = event({ type: "response.created", response: { model: selected } });
	for (const [stream, expected] of [
		[start + response(reported), reported],
		[start + response(), selected],
		[response(), undefined],
		[response("auto"), undefined],
		[response("sk-proj-no-echo"), undefined],
		[response("eyJhbGci.fake.signature"), undefined],
		[response("gpt-5\n伪造信息"), undefined],
		[response("x".repeat(129)), undefined],
		[response("x-original-token"), undefined],
	]) {
		const api = setup(undefined, ok(catalog), ok(stream));
		const result = await api.ask(question);
		assert.equal(result.model, selected);
		assert.equal(result.text, "已收到");
		assert.equal(result.servedModel, expected);
		assert.deepEqual(api.calls.map(c => c.url), ["https://api.openai.com/v1/models", "https://api.openai.com/v1/responses"]);
		assert.ok(api.calls.every(c => !c.headers["ChatGPT-Account-Id"] && c.headers.Authorization === "Bearer original-token"));
	}
});

test("Codex 订阅仅向本通道发送凭证，401 后刷新令牌和工作区，保留图文、搜索和思考强度", async () => {
	const api = setup("codex", ok(catalog), { status: 401 }, ok(catalog), ok(response(reported)));
	const result = await api.ask({ messages: [user("第一问"), { role: "assistant", parts: [{ type: "text", text: "回答" }] }, { role: "user", parts: [photo] }], system: "识图", webSearch: true, effort: "high" });
	assert.equal(result.servedModel, reported);
	assert.deepEqual(api.access, [{ accountId: "first", kind: "codex" }, { accountId: "first", kind: "codex", force: true, previousToken: "first-token" }]);
	for (const [i, call] of api.calls.entries()) {
		const prefix = i < 2 ? "first" : "second";
		assert.equal(call.url, "https://chatgpt.com/backend-api/codex/" + (i % 2 ? "responses" : "models?client_version=0.178.0"));
		assert.equal(call.headers.Authorization, "Bearer " + prefix + "-token");
		assert.equal(call.headers["ChatGPT-Account-Id"], prefix + "-workspace");
		assert.equal(call.headers.originator, "siri_llm");
		assert.equal(call.headers["User-Agent"], "SiriLLM/1.0 (Surge)");
		assert.equal(call["auto-cookie"], false);
		assert.equal(call["auto-redirect"], false);
	}
	const body = JSON.parse(api.calls.at(-1).body);
	assert.deepEqual(body.tools, [{ type: "web_search" }]);
	assert.equal(body.reasoning.effort, "high");
	assert.equal(body.store, false);
	assert.equal(body.stream, true);
	assert.equal(body.instructions, "识图");
	assert.ok(body.input.every(item => item.type === "message"));
	assert.deepEqual(body.input[0].content, [{ type: "input_text", text: "第一问" }]);
	assert.deepEqual(body.input[1].content, [{ type: "output_text", text: "回答" }]);
	assert.deepEqual(body.input[2].content[0], { type: "input_image", image_url: "data:image/png;base64," + photo.data, detail: "auto" });
	assert.equal(body.input[2].content[1].type, "input_text");
});

test("Codex 模型目录可供面板读取，缺少设备登录或工作区时不尝试其他授权", async () => {
	const api = setup("codex", ok(catalog));
	assert.deepEqual(await api.listModels(), [{ slug: selected, display_name: selected, levels: ["high"] }]);
	assert.equal(api.calls.length, 1);
	assert.equal(api.calls[0].method, "GET");
	let attempts = 0;
	const auth = { status: api.status, access() { attempts++; } };
	for (const codex of [undefined, { access: () => ({ token: "missing-workspace" }) }]) {
		const blocked = createInference({ auth, codex, request() { attempts++; } });
		await assert.rejects(blocked.listModels(), /登录/);
	}
	assert.equal(attempts, 0);
});

test("Codex 目录查询期间切换授权通道，不继续发送消息；工作区标识不进入回复", async () => {
	const api = setup("codex", state => { delete state.accounts[0].kind; return ok(catalog); });
	await assert.rejects(api.ask(question), /切换或退出/);
	assert.equal(api.calls.length, 1);
	const unsafe = setup("codex", ok(catalog), ok(response("first-workspace")));
	assert.equal((await unsafe.ask(question)).servedModel, undefined);
});

test("测试连接传出服务端型号，Siri 和视觉可选展示，历史及写作正文不包含模型附注", async () => {
	surge.reset();
	const api = setup("codex", ...Array.from({ length: 5 }, () => [ok(catalog), ok(response(reported))]).flat());
	registerPhonePlan(api);
	const args = { Provider: "siwc" };
	const cfg = resolveConfig(args);
	const result = await testModel(cfg);
	assert.equal(result.model, "auto");
	assert.equal(result.servedModel, reported);
	async function submit(body, url) {
		surge.done.length = 0;
		setInput({ body, url, argument: argString(args) });
		await run();
		const frames = parseFrames(surge.done[0].response.body);
		return { frames, ...joinDeltas(frames) };
	}
	const ask = siriBody(user("测试").parts);
	assert.equal((await submit(ask)).json.content, "已收到");
	assert.equal(readState().last.model, reported);
	saveSettings({ set: { SiwcShowModel: "1" } });
	const first = await submit(ask);
	assert.ok(first.json.content.endsWith(reported));
	const id = first.frames.find(frame => frame.event === "session.created").data["session.created"].id;
	const next = await submit(visionBody([{ type: "image_url", image_url: { url: "data:image/png;base64," + photo.data } }]), "https://prod-yabuli.qianwen.com/v1/sessions/" + id + "/responses");
	assert.ok(next.json.content.endsWith(reported));
	const history = JSON.parse(api.calls.at(-1).body).input.find(m => m.role === "assistant");
	assert.equal(history.content[0].text, "已收到");
	const compose = await submit(composeBody(user("写信").parts));
	assert.equal(compose.json.body, "已收到");
	assert.equal(readState().last.model, reported);
});
