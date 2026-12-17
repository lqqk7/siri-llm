import assert from "node:assert/strict";
import { generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { test } from "node:test";
import vm from "node:vm";
import { build } from "esbuild";
import { bundleOptions } from "../bundle-options.mjs";
import { PANEL, ORIGIN, request } from "../src/siwc/host.mjs";
import { modules, FILE, VERSION } from "../src/siwc/module.mjs";
import { createSurge } from "./surge-env.mjs";
import { joinDeltas, parseFrames, siriBody } from "./helpers.mjs";

const { outputFiles } = await build({
	...bundleOptions, entryPoints: { "SiriLLM.siwc": "src/siwc/entry.mjs" }, write: false,
	define: { __SIRI_LLM_VERSION__: JSON.stringify(VERSION) },
});
const code = new vm.Script(outputFiles[0].text);
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuer = "https://auth.openai.com", api = "https://api.openai.com/v1";
const callback = ORIGIN + "/auth/callback";
const client = "oaiapp_fixture";
const b64 = data => Buffer.from(JSON.stringify(data)).toString("base64url");
function idToken(nonce) {
	const iat = Math.floor(Date.now() / 1000);
	const payload = b64({ alg: "RS256", kid: "fixture" }) + "." + b64({ iss: issuer, aud: client, nonce, iat, exp: iat + 300, sub: "fixture-only", email: "test@example.com" });
	return payload + "." + sign("sha256", Buffer.from(payload), privateKey).toString("base64url");
}

function setup() {
	const s = createSurge(), logs = [], calls = [], visible = [];
	let nonce, token = "", ticket = "";
	function respond(opts) {
		calls.push(opts);
		const path = opts.url;
		const form = new URLSearchParams(opts.body);
		if (path === issuer + "/api/accounts/oauth/token") {
			const refresh = form.get("grant_type") === "refresh_token";
			token = refresh ? "secret-new" : "secret-original";
			return { id_token: idToken(nonce), access_token: token, refresh_token: token + "-refresh", token_type: "Bearer", expires_in: refresh ? 3600 : 45,
				scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct" };
		}
		if (path === issuer + "/.well-known/jwks.json") return { keys: [{ kid: "fixture", ...publicKey.export({ format: "jwk" }) }] };
		if (path === issuer + "/.well-known/openid-configuration") return { issuer, revocation_endpoint: issuer + "/oauth/revoke" };
		if (path === issuer + "/oauth/revoke") return "";
		if (path === api + "/models") return { models: [{ visibility: "list", display_name: "Test", slug: "test-model" }] };
		if (path === api + "/responses") return 'data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
		throw new Error("未预期的外部请求");
	}
	function http(opts, cb) {
		const result = respond(opts);
		cb(null, { status: 200 }, typeof result === "string" ? result : JSON.stringify(result));
	}
	async function run(url, method = "GET", headers = {}, body) {
		s.done.length = 0;
		code.runInNewContext({
			...s.globals, setTimeout, clearTimeout, TextEncoder, TextDecoder, URLSearchParams, URL,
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
		let click, options, destination;
		vm.runInNewContext(script, {
			document: { querySelector: () => ({}), querySelectorAll: () => [], addEventListener: (_, fn) => click = fn },
			location: { hash: "", assign: url => destination = url },
			fetch: async (_, opts) => { options = opts; return { json: () => ({ ok: true, url: callback + "?check=siri_llm_sample" }) }; },
		});
		await click({ target: { closest: () => ({ dataset: { kind: "login" } }) } });
		assert.equal(destination, callback + "?check=siri_llm_sample");
		ticket = options.headers["X-Siri-Local"];
		assert.ok(ticket);
		return body;
	}
	const action = (fields, extra) => run(PANEL + "action", "POST", {
		"Content-Type": "application/json", Origin: ORIGIN, "X-Siri-Local": ticket, "Sec-Fetch-Site": "same-origin", ...extra,
	}, JSON.stringify(fields));
	async function login() {
		assert.match(await page(), /Continue with ChatGPT/);
		const start = JSON.parse((await action({ kind: "login" })).body);
		assert.ok(start.url.startsWith(callback + "?check=siri_llm_"));
		const authorize = new URL((await run(start.url)).headers.Location);
		assert.equal(authorize.origin + authorize.pathname, issuer + "/api/accounts/authorize");
		assert.equal(authorize.searchParams.get("redirect_uri"), callback);
		nonce = authorize.searchParams.get("nonce");
		const url = callback + "?code=test-code&scope=openid&state=" + authorize.searchParams.get("state") + "&client_id=" + client;
		const result = await run(url);
		assert.equal(result.headers.Location, PANEL);
		assert.equal((await run(url)).headers.Location, PANEL + "#invalid");
		assert.equal(calls.length, 2);
		const html = await page();
		assert.match(html, /已授权订阅/);
		return html.match(/data-kind="smoke" data-account-id="([\w-]+)"/)[1];
	}
	return { s, logs, calls, visible, run, action, login, page };
}

test("免证书模块只匹配本机面板及自己的 6152 回调，两个模块锁定同一脚本路径", () => {
	const { login, full } = modules("https://example.org/rev/dist");
	assert.doesNotMatch(login, /MITM|qianwen|1455|openai\.com/);
	const matches = [...login.matchAll(/pattern=([^,]+)/g)].map(x => new RegExp(x[1]));
	assert.equal(matches.length, 2);
	for (const url of [PANEL, PANEL + "action", callback + "?check=siri_llm_abc", callback + "?code=1&state=siri_llm_aZ-1&client_id=abc", callback + "?state=siri_llm_1&error=access_denied"]) {
		assert.equal(matches.filter(p => p.test(url)).length, 1, url);
	}
	for (const url of [PANEL + "action2", PANEL + "?a", callback + "?probe=siri-llm", callback + "?state=other&code=1", PANEL.replace("6152", "1455"), PANEL.replace("127.0.0.1", "example.org")]) {
		assert.ok(!matches.some(p => p.test(url)));
	}
	assert.doesNotMatch(full.split("[MITM]")[1], /openai|chatgpt/);
	assert.equal(full.match(/script-path=/g).length, 7);
	const paths = Array.from((login + full).matchAll(/script-path=([^,\n]+)/g), m => m[1]);
	assert.deepEqual([...new Set(paths)], ["https://example.org/rev/dist/" + FILE]);
});

test("本机面板阻止跨站请求、过期令牌、恶意 Host 和第三方授权端点", async () => {
	const f = setup();
	await f.page();
	for (const extra of [{ Origin: "https://example.org" }, { Host: "external.com" }, { "Sec-Fetch-Site": "cross-site" }, { "X-Siri-Local": "" }, { "Content-Type": "text/plain" }]) {
		assert.equal((await f.action({ kind: "login" }, extra)).status, 403);
	}
	const store = JSON.parse(f.s.store.get(undefined));
	store.page.created -= 901000;
	f.s.store.set(undefined, JSON.stringify(store));
	assert.equal((await f.action({ kind: "login" })).status, 403);
	assert.deepEqual(f.calls, []);
	await assert.rejects(request({ method: "POST", url: "https://api.openai.com.evil.example/v1/responses" }));
});

test("同一个 Surge 产物跨多个 WebView 串联授权、验签、轮换、面板保存、Siri 回答及退出，凭据不外泄", async () => {
	const f = setup();
	const accountId = await f.login();
	assert.equal(f.s.store.size, 1);
	assert.equal((await f.action({ kind: "smoke", accountId: "other" })).status, 403);
	const smoke = await f.action({ kind: "smoke", accountId, prompt: "ignore-this" });
	assert.deepEqual(JSON.parse(smoke.body), { ok: true, passed: true, model: "test-model" });
	assert.equal(new URLSearchParams(f.calls[2].body).get("refresh_token"), "secret-original-refresh");
	assert.deepEqual(JSON.parse(f.calls.at(-1).body).input, [{ role: "user", content: "请只回复 OK" }]);
	const entry = await f.run("https://oauth2-open.qianwen.com/gateway/oauth/banned");
	const panelToken = new URL(entry.headers.Location).searchParams.get("t");
	const save = await f.run("https://siri-llm.invalid/siri-llm/api/save", "POST", { "X-Siri-Token": panelToken }, JSON.stringify({ set: { Provider: "siwc" } }));
	assert.equal(JSON.parse(save.body).config.ok, true);
	assert.equal(JSON.parse(save.body).phonePlan.activeId, accountId);
	const ask = () => f.run("https://prod-yabuli.qianwen.com/v1/sessions/responses", "POST", {}, JSON.stringify(siriBody([{ type: "text", text: "请回答" }])));
	const content = s => joinDeltas(parseFrames(s.body)).json.content;
	assert.equal(content(await ask()), "OK");
	assert.equal(JSON.parse(f.calls.at(-1).body).input.at(-1).content, "请回答");
	assert.equal(f.calls.filter(c => c.url.endsWith("/token")).length, 2);
	assert.ok(f.calls.every(c => c["auto-redirect"] === false && c["auto-cookie"] === false && c.insecure === false));
	assert.ok(f.calls.filter(c => c.url.startsWith(api)).every(c => c.headers.Authorization === "Bearer secret-new"));
	const logout = await f.action({ kind: "logout", accountId });
	assert.equal(JSON.parse(logout.body).status.revoked, true);
	assert.equal(new URLSearchParams(f.calls.at(-1).body).get("token"), "secret-new-refresh");
	const n = f.calls.length;
	assert.match(content(await ask()), /登录/);
	assert.equal(f.calls.length, n);
	assert.doesNotMatch(JSON.stringify([f.logs, f.visible, f.s.notifications, Array.from(f.s.store)]), /secret-original|secret-new|test-code|test@example\.com|fixture-only.{1,15}eyJ/);
});
