import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import "./surge-global.mjs";
import { local } from "../src/siwc/local.mjs";
import { ORIGIN, PANEL } from "../src/siwc/host.mjs";

// 执行本机页实际生成的脚本，手动推进时间，验证 Safari 返回、超时和手动检查。
async function open({ devicePending, accounts = [], action, ask } = {}) {
	const host = {
		status: () => ({ devicePending, accounts, activeId: accounts[0]?.id }),
		pageTicket: value => value === undefined ? "ticket" : value === "ticket",
		action, ask,
	};
	const { response: { body } } = await local({ method: "GET", url: PANEL }, host);
	const script = body.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)[1];
	const nodes = {}, events = {}, calls = [], timers = new Map();
	let time = 0, count = 0, reloads = 0;
	const buttons = Array.from(body.matchAll(/<button data-kind="([^"]+)"(?: data-account-id="([^"]+)")?/g), ([, kind, accountId]) => ({ dataset: { kind, accountId } }));
	const document = {
		querySelector: key => nodes[key] ??= {},
		querySelectorAll: () => buttons,
		addEventListener: (name, fn) => events[name] = fn,
	};
	vm.runInNewContext(script, {
		document, confirm: () => true, location: { reload() { reloads++; } },
		Date: { now: () => time },
		setTimeout(fn, ms) { timers.set(++count, { fn, at: time + ms }); return count; },
		clearTimeout: id => timers.delete(id),
		fetch: async (path, options) => {
			assert.equal(path, "./action");
			assert.equal(options.redirect, "error");
			assert.equal(options.credentials, "omit");
			calls.push(JSON.parse(options.body));
			const { response } = await local({
				url: PANEL + "action", method: options.method, body: options.body, headers: { Origin: ORIGIN, ...options.headers },
			}, host);
			return { status: response.status, json: () => JSON.parse(response.body) };
		},
	});
	const click = kind => events.click({ target: { closest: () => buttons.find(b => b.dataset.kind === kind) } });
	async function advance(ms) {
		time += ms;
		assert.ok(timers.size <= 1);
		for (const [id, timer] of [...timers]) {
			if (timer.at <= time) {
				timers.delete(id);
				await timer.fn();
			}
		}
	}
	function hide(hidden) {
		document.hidden = hidden;
		events.visibilitychange();
	}
	return { body, nodes, calls, timers, advance, click, hide, reloads: () => reloads };
}

const code = { interval: 5, expiresAt: 60_000, userCode: "DEMO-XXXX" };
test("设备码只在发起页展示，切换到授权页暂停，返回后按轮询间隔完成且不并发", async () => {
	let finish;
	const p = await open({
		action: async ({ kind }) => kind === "device-start" ? { ok: true, ...code } : new Promise(resolve => finish = resolve),
	});
	assert.match(p.body, /href="https:\/\/auth\.openai\.com\/codex\/device" target="_blank" rel="noopener noreferrer"/);
	assert.match(p.body, /Codex 设备码登录/);
	assert.doesNotMatch(p.body, /Continue with ChatGPT|data-kind="login"|auth\/callback|网页授权/);
	await p.click("device-start");
	assert.equal(p.nodes["#device-code"].textContent, code.userCode);
	await p.click("device-poll");
	await p.click("device-start");
	assert.deepEqual(p.calls, [{ kind: "device-start" }]);
	p.hide(true);
	await p.advance(8_000);
	assert.equal(p.timers.size, 0);
	p.hide(false);
	const first = p.advance(0);
	await p.click("device-poll");
	assert.equal(p.calls.length, 2);
	finish({ ok: true, completed: false, interval: 7 });
	await first;
	await p.advance(6_999);
	assert.equal(p.calls.length, 2);
	const second = p.advance(1);
	finish({ ok: true, completed: true });
	await second;
	assert.equal(p.reloads(), 1);
	assert.equal(p.nodes["#device-code"].textContent, "");
	assert.equal(p.timers.size, 0);
	assert.deepEqual(p.calls.slice(1), [{ kind: "device-poll" }, { kind: "device-poll" }]);
});
test("刷新仅恢复等待，取消后停止轮询且不再显示旧设备码", async () => {
	const p = await open({ devicePending: { ...code, deviceId: "secret-id" }, action: async () => ({ ok: true }) });
	assert.doesNotMatch(p.body, /DEMO-XXXX|secret-id/);
	assert.match(p.nodes["#message"].textContent, /刷新后/);
	assert.equal(p.nodes["#device-link"].hidden, true);
	await p.click("device-cancel");
	await p.advance(20_000);
	assert.equal(p.reloads(), 1);
	assert.deepEqual(p.calls, [{ kind: "device-cancel" }]);
});
test("Codex 账号重登仍用设备码，查询中断可手动重试，过期后清除显示", async () => {
	const p = await open({
		accounts: [{ kind: "codex", id: "first", label: "已退出", signedIn: false }],
		action: async ({ kind }) => kind === "device-start" ? { ok: true, ...code } : { ok: false, error: "连接中断" },
	});
	await p.click("device-start");
	assert.deepEqual(p.calls[0], { kind: "device-start", accountId: "first" });
	await p.advance(5_000);
	assert.match(p.nodes["#message"].textContent, /连接中断/);
	await p.advance(15_000);
	assert.equal(p.calls.length, 2);
	await p.click("device-poll");
	assert.equal(p.calls.length, 3);
	await p.advance(40_000);
	assert.match(p.nodes["#message"].textContent, /过期/);
	assert.equal(p.nodes["#device-code"].textContent, "");
	assert.equal(p.timers.size, 0);
});
test("本机问答测试优先显示上游实际模型", async () => {
	const p = await open({
		accounts: [{ kind: "codex", id: "first", label: "账号", signedIn: true, enabled: true }],
		ask: async () => ({ text: "OK", model: "auto", servedModel: "actual-model" }),
	});
	await p.click("smoke");
	assert.equal(p.nodes["#message"].textContent, "测试通过，收到 OK · actual-model");
});
test("Safari 在后台过期后切回，立即清除设备码，允许重新申请且不补发轮询", async () => {
	const p = await open({ action: async () => ({ ok: true, ...code }) });
	await p.click("device-start");
	p.hide(true);
	await p.advance(61_000);
	p.hide(false);
	assert.match(p.nodes["#message"].textContent, /已过期/);
	assert.equal(p.nodes["#device-code"].textContent, "");
	assert.equal(p.nodes["#device"].hidden, true);
	assert.equal(p.timers.size, 0);
	await p.click("device-start");
	assert.deepEqual(p.calls, [{ kind: "device-start" }, { kind: "device-start" }]);
});
test("服务端提前终止授权时允许立即重试", async () => {
	const p = await open({
		action: async ({ kind }) => kind === "device-start" ? { ok: true, ...code } : { ok: false, expired: true, error: "设备码失效" },
	});
	await p.click("device-start");
	await p.advance(5_000);
	assert.match(p.nodes["#message"].textContent, /设备码失效/);
	assert.equal(p.nodes["#device-code"].textContent, "");
	assert.equal(p.timers.size, 0);
	await p.click("device-start");
	assert.equal(p.calls.length, 3);
});
test("多账号仅显示 Codex，保留选择、退出和添加入口", async () => {
	const p = await open({
		accounts: [
			{ kind: "codex", id: "one", label: "账号一", signedIn: true, enabled: true },
			{ kind: "codex", id: "two", label: "账号二", signedIn: true, enabled: true },
			{ id: "old", label: "原有账号", signedIn: true, enabled: true },
		],
		action: async () => ({ ok: true, status: { historyCleared: true, revoked: true } }),
	});
	assert.match(p.body, /账号一 · 当前使用/);
	assert.match(p.body, /账号二/);
	assert.match(p.body, /Codex 设备码登录 · 添加账号/);
	assert.doesNotMatch(p.body, /原有账号|data-account-id="old"|data-kind="login"/);
	await p.click("select");
	await p.click("logout");
	assert.deepEqual(p.calls, [{ kind: "select", accountId: "two" }, { kind: "logout", accountId: "one" }]);
	assert.equal(p.reloads(), 2);
});
test("拒绝旧回调、旧登录、未知操作和不符合操作要求的入参", async () => {
	let calls = 0;
	const host = { pageTicket: () => true, action: () => calls++ };
	const headers = { Origin: ORIGIN, "X-Siri-Local": "ticket", "Content-Type": "application/json" };
	for (const url of [ORIGIN + "/auth/callback?check=siri_llm_demo", PANEL + "?code=demo"]) {
		const { response } = await local({ url, method: "GET" }, host);
		assert.equal(response.status, 403);
		assert.equal(response.headers.Location, undefined);
	}
	for (const data of [
		{ kind: "login" }, { kind: "unknown" }, { kind: "select" }, { kind: "logout" }, { kind: "smoke" },
		{ kind: "device-poll", accountId: "unused" }, { kind: "device-cancel", accountId: "unused" },
		{ kind: "device-start", url: "https://example.org" }, { kind: "device-start", accountId: "../" },
	]) {
		const { response } = await local({ url: PANEL + "action", method: "POST", headers, body: JSON.stringify(data) }, host);
		assert.equal(response.status, 403);
	}
	assert.equal(calls, 0);
});
