import assert from "node:assert/strict";
import { test } from "node:test";
import { surge, setInput } from "./surge-global.mjs";
import { createHost, request } from "../src/siwc/host.mjs";
import { imageResult, usageText } from "../src/siwc/codex-tools.mjs";
import { imageCommand } from "../src/siwc/drawing.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { buildView, handleApi } from "../src/web-api.mjs";
import { saveSettings, readSettings } from "../src/settings.mjs";

const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAA1BMVEUAAIBKwr76AAAADElEQVQI12NgYGAAAAAEAAEnNCcKAAAAAElFTkSuQmCC";
const image = { type: "image_generation_call", result: b64, status: "completed" };
const frame = data => "data: " + JSON.stringify(data) + "\r\n\r\n";
const item = frame({ type: "response.output_item.done", item: image });
const done = (...output) => frame({ type: "response.completed", response: { status: "completed", output } });
const draw = { operation: "generate", prompt: "小猫" };
const cfg = { model: "gpt-test" };
const api = (op, body) => handleApi(op, JSON.stringify(body));
function setup(send) {
	surge.reset();
	setInput();
	const accounts = ["a", "b"].map(id => ({ id, kind: "codex", label: "账号" + id, codex: {
		access: "private-access-" + id, accountId: "private-workspace-" + id, expiresAt: Date.now() + 600000,
	} }));
	accounts.push({ id: "original", label: "other-login", session: { access: "private-legacy" } });
	$persistentStore.write(JSON.stringify({ accounts, activeId: "a" }));
	const calls = [];
	const host = createHost($persistentStore, async req => {
		calls.push(req);
		assert.equal(req["auto-redirect"], false);
		assert.equal(req["auto-cookie"], false);
		return send ? send(req) : { status: 200, body: item + done() };
	});
	registerPhonePlan(host);
	saveSettings({ set: { Provider: "siwc", ImageBridgeEnabled: "1", ImageBridgeKey: "private-old-image", ImageBridgeURL: "https://example.org" } });
	return { host, calls, select: accountId => host.action({ kind: "select", accountId }) };
}

test("只使用设备码登录，忽略旧配对和授权，绘图开关逐账号保存且阻止过期草稿", async () => {
	const { host, calls, select } = setup();
	const first = buildView();
	assert.equal(first.config.image, null);
	assert.doesNotMatch(JSON.stringify(first), /ImageBridge|private-|other-login/);
	assert.equal((await host.action({ kind: "login" })).ok, false);
	assert.equal((await select("original")).ok, false);
	for (const url of ["https://api.openai.com/v1/responses", "https://auth.openai.com/api/accounts/oauth/token", "https://chatgpt.com/backend-api/codex/responses?evil", "https://example.org/siri-image/v1/jobs"]) {
		await assert.rejects(request({ method: "POST", url }));
	}
	await assert.rejects(api("save", { set: { ImageBridgeEnabled: "1" } }));
	await assert.rejects(api("save", { set: { "SiwcNativeImage@a": "1" }, accountId: "a" }));
	const saved = await api("save", { set: { SiwcNativeImage: "1", SiwcShowModel: "1" }, accountId: "a" });
	assert.equal(saved.config.image.provider, undefined);
	assert.equal(saved.config.image.label, "Codex 直连");
	assert.equal(saved.values.SiwcShowModel, "1");
	assert.equal(readSettings().ImageBridgeKey, "private-old-image");
	await select("b");
	assert.equal(buildView().values.SiwcNativeImage, "0");
	await assert.rejects(api("draw", { ...draw, accountId: "a" }), /切换/);
	await assert.rejects(api("save", { set: { SiwcNativeImage: "1" }, accountId: "a" }), /切换/);
	await select("a");
	assert.equal(buildView().values.SiwcNativeImage, "1");
	await api("save", { remove: ["SiwcNativeImage"], accountId: "a" });
	assert.equal(buildView().config.image, null);
	assert.deepEqual(calls, []);
});

test("订阅额度按 API 实际窗口展示，不猜空值、不跨账号、不泄露工作区或用户信息", async () => {
	const primary_window = { limit_window_seconds: 18000, used_percent: 25.8 };
	const secondary_window = { limit_window_seconds: 604800, used_percent: 0 };
	const usage = { plan_type: "plus", email: "private-email", rate_limit: { primary_window, secondary_window } };
	const expected = "Plus · 5小时剩余 74.2% · 7天剩余 100%";
	assert.equal(usageText(usage), expected);
	assert.equal(usageText({ rate_limit: { primary_window: secondary_window, secondary_window: null } }), "7天剩余 100%");
	assert.equal(usageText({ rate_limit: { primary_window: { used_percent: -1 } } }), undefined);
	const { calls, select } = setup(() => ({ status: 200, body: JSON.stringify(usage) }));
	assert.equal((await api("balance", {})).balance, expected);
	assert.equal(calls[0].url, "https://chatgpt.com/backend-api/wham/usage");
	assert.equal(calls[0].headers["ChatGPT-Account-Id"], "private-workspace-a");
	assert.equal(buildView().status.balance, expected);
	assert.doesNotMatch(JSON.stringify(buildView()), /private-/);
	await select("b");
	assert.equal(buildView().status.balance, null);
});

test("只接受完整最终图片，重复事件不重复发布，拒绝局部图、断流、错误和多张结果", () => {
	const partial = frame({ type: "response.image_generation_call.partial_image", partial_image_b64: b64 });
	assert.equal(imageResult(partial + item + done(image)), b64);
	assert.equal(imageResult(done(image)), b64);
	for (const bad of [partial + done(), item, item + frame({ type: "error" }) + done(), item + done({ ...image, result: "aaaa" }), done({ ...image, status: "in_progress" }), done({ ...image, result: "not base64" })]) {
		assert.throws(() => imageResult(bad), /完整图片/);
	}
});

test("识别明确绘图口令，改图只引用本账号图片，查看缓存不再请求，拒绝无效附件", async () => {
	const { host, calls, select } = setup();
	const cmd = (text, role = "user") => imageCommand({ role, parts: [{ type: "text", text }] });
	for (const t of ["不要画一张图", "我想知道生图功能怎么用", "这是改图吗？", "生图功能怎么用？", "改图软件推荐", "搜索画一张图的方法"]) assert.equal(cmd(t), null);
	assert.equal(cmd("画一张小猫", "assistant"), null);
	assert.equal(cmd("帮我画一幅小猫").prompt, "小猫");
	assert.equal(cmd("改图，把花改成蓝色").operation, "edit");
	await assert.rejects(host.draw(cfg, "a", { ...cmd("改图，白色"), photos: [{ type: "image", mime: "image/png", data: "bad" }] }, 10), /请只附一张/);
	const first = await host.draw(cfg, "a", draw, 10);
	assert.equal(first.b64, b64);
	const latest = () => host.draw(cfg, host.status().activeId, { operation: "latest" }, 10);
	assert.equal((await latest()).b64, b64);
	assert.equal((await latest()).published.url, first.published.url);
	await select("b");
	await assert.rejects(latest(), /没有可用/);
	await assert.rejects(host.draw(cfg, "b", cmd("改图，加月亮"), 10), /没有可用/);
	await select("a");
	await host.draw(cfg, "a", cmd("改图，加月亮"), 10);
	assert.equal(calls.length, 2);
	assert.equal(calls[1].url, "https://chatgpt.com/backend-api/codex/responses");
	const body = JSON.parse(calls[1].body);
	assert.equal(body.input[0].content[1].image_url, "data:image/png;base64," + b64);
	assert.deepEqual(body.tools, [{ type: "image_generation", output_format: "png" }]);
	assert.doesNotMatch(calls[1].body, /小猫|private-/);
	assert.deepEqual(surge.blocked, []);
});

test("断网、限流、超时和成功后切号均不重放绘图，不返回上游原文或写错账号", async () => {
	for (const status of [0, 302, 429, 500, 200]) {
		const { host, calls, select } = setup(async () => {
			if (!status) throw new Error("private-transport");
			if (status === 200) await select("b");
			return { status, body: status === 200 ? item + done() : "private-upstream" };
		});
		await assert.rejects(host.draw(cfg, "a", draw, 20), e => !e.message.includes("private"));
		assert.equal(calls.length, 1);
		assert.equal($persistentStore.read("SiriLLMCodexImage_a"), null);
		assert.equal($persistentStore.read("SiriLLMCodexImage_b"), null);
	}
});
