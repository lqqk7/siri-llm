import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { readSettings } from "../src/settings.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { buildView, handleApi } from "../src/web-api.mjs";
import { openPanel } from "./panel-harness.mjs";

test("仅注册本机宿主后显示订阅入口，刷新不丢草稿，测试和保存均不使用 API 密钥", async () => {
	const before = buildView();
	assert.ok(!("phonePlan" in before));
	assert.ok(!before.providers.some(p => p.id === "siwc"));

	let status = { activeId: null, accounts: [] };
	const calls = [];
	registerPhonePlan({
		status: () => status,
		ask: async input => {
			calls.push(input);
			return { text: "pong", model: "auto", toolCalls: [] };
		},
	});
	const panel = await openPanel({ args: { Provider: "openai", OpenAIKey: "unused-secret", ImageProvider: "openai", WebSearch: "1" } });
	assert.match(buildView().providers.find(p => p.id === "codex").label, /Mac/);
	panel.choose(panel.select("对话模型", "服务商"), "siwc");
	assert.deepEqual(panel.labels("对话模型"), ["服务商", "当前账号", "订阅状态", "模型"]);
	assert.ok(!panel.titles().includes("绘图"));
	assert.ok(!panel.titles().includes("联网搜索"));
	const card = panel.section("对话模型");
	assert.match(card.textContent, /未登录/);
	assert.match(card.textContent, /自动续期/);
	const link = card.findAll(el => el.tagName === "A")[0];
	assert.equal(link.textContent, "登录或管理 ChatGPT");
	assert.equal(link.attrs.href, "http://127.0.0.1:6152/siri-llm/");
	assert.equal(link.attrs.target, "_blank");
	assert.equal(link.attrs.rel, "noopener noreferrer");
	const send = () => panel.cardButton("测试连接", "发送测试");
	assert.ok(send().disabled);
	const draft = JSON.stringify({ values: { Provider: "siwc" } });
	assert.equal((await handleApi("test", draft)).ok, false);
	assert.equal((await handleApi("models", draft)).ok, false);

	status = { activeId: "local", accounts: [{ id: "local", label: "A*** 01", enabled: false, signedIn: true }] };
	panel.button("刷新状态").click();
	await panel.settle();
	assert.match(panel.section("对话模型").textContent, /未授权订阅/);
	assert.ok(send().disabled);
	assert.equal((await handleApi("test", draft)).ok, false);
	assert.equal(calls.length, 0);
	await assert.rejects(handleApi("save", JSON.stringify({ set: { Provider: "siwc" } })), /请先登录/);
	assert.deepEqual(readSettings(), {});

	status.accounts[0].enabled = true;
	panel.button("刷新状态").click();
	await panel.settle();
	assert.ok(panel.barShown());
	assert.match(panel.section("对话模型").textContent, /已授权/);
	assert.ok(!send().disabled);
	send().click();
	await panel.settle();
	assert.equal(panel.section("测试连接").querySelector(".reply").textContent, "pong");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].model, "auto");
	assert.deepEqual(readSettings(), {});
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(readSettings(), { Provider: "siwc" });
	assert.deepEqual(await handleApi("models"), { ok: true, models: ["auto"], hidden: [] });
	assert.equal((await handleApi("draw")).ok, false);
	panel.go("概览");
	assert.equal(panel.heroValue("当前账号"), "A*** 01");
	assert.equal(panel.heroValue("订阅状态"), "已授权");
	assert.ok(!panel.hasHeroRow("密钥"));
	assert.ok(!panel.hasHeroRow("配对密钥"));
	assert.ok(!panel.dump().includes("unused-secret"));
	panel.choose(panel.select("对话模型", "服务商"), "openai");
	assert.ok(panel.titles().includes("绘图"));
	assert.equal(surge.calls.length, 0);
});
