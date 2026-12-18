import assert from "node:assert/strict";
import { test } from "node:test";
import { openPanel } from "./panel-harness.mjs";
import { registerPhonePlan } from "../src/siwc/runtime.mjs";
import { buildView } from "../src/web-api.mjs";

const card = "Codex 直连绘图";
const image = { ok: true, mime: "image/png", width: 48, height: 48, size: 500, b64: "aW1hZ2U=" };

// 模拟本机设置和订阅绘图，页面事件、请求及状态切换由真实面板处理。
async function open(draw) {
	let activeId = "first";
	let saved = { SiwcNativeImage: "0" };
	registerPhonePlan({ status: () => ({ activeId, accounts: [{ id: activeId, label: "A***", kind: "codex", signedIn: true, enabled: true }] }) });
	const panel = await openPanel({
		args: { Provider: "siwc", ImageProvider: "openai" },
		transport: async (action, init) => {
			const body = JSON.parse(init.body);
			if (action === "draw") return { status: 200, json: () => draw(body) };
			if (action === "save") Object.assign(saved, body.set);
			if (action === "reset") saved = { SiwcNativeImage: "0" };
			const view = buildView();
			Object.assign(view.values, saved);
			return { status: 200, json: async () => view };
		},
	});
	const enable = () => panel.toggle(card);
	return { panel, enable, switchAccount: () => { activeId = "second"; saved = { SiwcNativeImage: "1" }; } };
}

test("直连绘图默认关闭，启用后只发送当前提示词，查看缓存不触发第二次生成", async () => {
	const { panel, enable } = await open(async () => image);
	assert.equal(panel.isOn(card), false);
	assert.equal(panel.switchOf("回答显示模型").getAttribute("aria-checked") === "true", false);
	panel.switchOf("回答显示模型").click();
	assert.equal(panel.switchOf("回答显示模型").getAttribute("aria-checked") === "true", true);
	panel.switchOf("回答显示模型").click();
	assert.equal(panel.switchOf("回答显示模型").getAttribute("aria-checked") === "true", false);
	assert.ok(!panel.hasButton("测试桥接"));
	assert.ok(!panel.dump().includes("绘图桥接"));
	enable();
	assert.equal(panel.barCount(), "1 项未保存");
	panel.button("保存").click();
	await panel.settle();
	assert.deepEqual(panel.calls.find(c => c.action === "save").body.set, { SiwcNativeImage: "1" });
	panel.type(panel.area(card), "蓝鲸");
	panel.button("画一张试试").click();
	assert.ok(panel.button("查看最近一张").disabled);
	await panel.settle();
	assert.deepEqual(panel.calls.at(-1).body, { operation: "generate", accountId: "first", prompt: "蓝鲸", values: {} });
	panel.button("查看最近一张").click();
	await panel.settle();
	assert.equal(panel.section(card).querySelector("img").attrs.src, "data:image/png;base64," + image.b64);
	assert.deepEqual(panel.calls.filter(c => c.action === "draw").map(c => c.body.operation), ["generate", "latest"]);
	panel.toggle(card);
	assert.equal(panel.section(card).querySelector("img"), null);
});

test("换号后丢弃迟到的图片，切换服务商或恢复设置后不显示上一个结果", async () => {
	let finish;
	const { panel, enable, switchAccount } = await open(async ({ accountId }) => {
		if (accountId === "first") return new Promise(resolve => { finish = resolve; });
		return image;
	});
	enable();
	panel.type(panel.area(card), "蓝鲸");
	panel.button("画一张试试").click();
	switchAccount();
	panel.button("刷新状态").click();
	await panel.settle();
	assert.equal(panel.area(card).value, "");
	assert.equal(panel.button("查看最近一张").disabled, false);
	finish(image);
	await panel.settle();
	assert.equal(panel.section(card).querySelector("img"), null);
	panel.button("查看最近一张").click();
	await panel.settle();
	assert.equal(panel.calls.at(-1).body.accountId, "second");
	assert.ok(panel.section(card).querySelector("img"));
	panel.choose(panel.select("对话模型", "服务商"), "openai");
	assert.ok(!panel.titles().includes(card));
	assert.ok(panel.titles().includes("绘图"));
	assert.equal(panel.section("绘图").querySelector("img"), null);
	panel.choose(panel.select("对话模型", "服务商"), "siwc");
	assert.equal(panel.section(card).querySelector("img"), null);
	panel.button("查看最近一张").click();
	await panel.settle();
	panel.go("设置");
	panel.button("恢复为模块参数").click();
	panel.answer("恢复");
	await panel.settle();
	enable();
	assert.equal(panel.section(card).querySelector("img"), null);
});
