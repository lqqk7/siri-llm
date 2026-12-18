import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { test } from "node:test";
import { createVerifier } from "../src/siwc/crypto.mjs";
import { createDeviceAuth } from "../src/siwc/device-auth.mjs";

const base = "https://auth.openai.com";
const client = "app_EMoamEEZ73f0CkXaXp7hrann";
const device = base + "/api/accounts/deviceauth/";
const workspace = "test-workspace";
const namespace = "https://api.openai.com/auth";
const response = (data, status = 200) => ({ status, body: JSON.stringify(data) });
const tokens = (i = 1) => ({ access_token: "access-" + i, refresh_token: "refresh-" + i, id_token: "id-" + i, expires_in: 3600 });
const login = { device_auth_id: "private-device", user_code: "SAFE-TEST", interval: "3" };
const code = { authorization_code: "private-code", code_verifier: "private-verifier" };
const web = { id: "legacy", session: { access: "legacy-secret" } };
const state = () => ({ accounts: [web], activeId: web.id, page: { id: "page" } });

function fixture(initial = state()) {
	let time = Date.now(), data = initial;
	const mock = {
		get data() { return data; },
		now: () => time, tick(ms = 3000) { time += ms; }, calls: [], checks: [],
		verify: () => ({ sub: "user", [namespace]: { chatgpt_account_id: workspace } }),
		reply: ({ url }) => {
			if (url === device + "usercode") return response(login);
			if (url === device + "token") return response(code);
			if (url === base + "/oauth/token") return response(tokens());
			if (url === base + "/oauth/revoke") return response({}, 204);
			throw new Error("unknown endpoint");
		},
	};
	const deps = {
		read: () => data,
		write(value) { data = structuredClone(value); },
		now: mock.now,
		random: n => randomBytes(n).toString("base64url"),
		sleep: () => new Promise(resolve => setTimeout(resolve, 1)),
		request(call) { mock.calls.push(call); return mock.reply(call); },
		verify(token, params) { mock.checks.push({ token, params }); return mock.verify(token, params); },
	};
	const auth = createDeviceAuth(deps);
	return Object.assign(mock, {
		auth, deps,
		async signIn(accountId) {
			await auth.start({ accountId });
			mock.tick();
			assert.deepEqual(await auth.poll(), { completed: true });
			return data.activeId;
		},
	});
}

test("Codex 设备码使用固定地址、等待服务端指定间隔、核验声明，公开数据无凭据且不影响既有授权", async () => {
	const f = fixture();
	const visible = await f.auth.start();
	assert.deepEqual(visible, { userCode: login.user_code, interval: 3, expiresAt: f.now() + 900000 });
	assert.deepEqual(f.auth.pending(), { interval: 3, expiresAt: visible.expiresAt });
	assert.equal(f.calls[0].url, device + "usercode");
	assert.deepEqual(JSON.parse(f.calls[0].body), { client_id: client });
	assert.equal((await f.auth.poll()).completed, false);
	assert.equal(f.calls.length, 1);
	for (const status of [403, 404]) {
		f.tick();
		const old = f.reply;
		f.reply = () => response("private-body", status);
		assert.deepEqual(await f.auth.poll(), { completed: false, interval: 3, expiresAt: visible.expiresAt });
		f.reply = old;
	}
	assert.deepEqual(JSON.parse(f.calls[1].body), { device_auth_id: login.device_auth_id, user_code: login.user_code });
	f.tick();
	assert.deepEqual(await f.auth.poll(), { completed: true });
	assert.equal(f.auth.pending(), null);
	const last = f.calls.at(-1);
	assert.equal(last.url, base + "/oauth/token");
	assert.deepEqual(Object.fromEntries(new URLSearchParams(last.body)), {
		grant_type: "authorization_code", client_id: client, redirect_uri: base + "/deviceauth/callback",
		code: code.authorization_code, code_verifier: code.code_verifier,
	});
	assert.deepEqual(f.checks, [{ token: "id-1", params: { clientId: client } }]);
	for (const call of f.calls) {
		assert.equal(call.method, "POST");
		assert.equal(call["auto-cookie"], false);
		assert.equal(call["auto-redirect"], false);
		assert.equal(call.redirection, false);
		assert.equal(call.headers.Authorization, undefined);
	}
	const a = f.data.accounts[1];
	assert.equal(a.kind, "codex");
	assert.equal(a.id, f.data.activeId);
	assert.equal(a.session, undefined);
	assert.equal(a.codex.expiresAt, f.now() + 3600000);
	assert.deepEqual(f.data.accounts[0], web);
	assert.deepEqual(f.data.page, state().page);
	assert.deepEqual(await f.auth.access({ accountId: a.id }), { token: "access-1", accountId: workspace });
	await assert.rejects(f.auth.poll(), { code: "DEVICE_EXPIRED" });
});

test("首次设备登录可从空存储开始，重登保留本地编号，换工作区不覆盖原登录", async () => {
	const f = fixture(null);
	const first = await f.signIn();
	assert.equal(await f.signIn(first), first);
	assert.equal(f.data.accounts.length, 1);
	f.verify = () => ({ sub: "user", [namespace]: { chatgpt_account_id: "other" } });
	await assert.rejects(f.signIn(first), { code: "ACCOUNT_CHANGED" });
	assert.equal(f.data.activeId, first);
	assert.equal((await f.auth.access()).accountId, workspace);
	const second = await f.signIn();
	assert.notEqual(second, first);
	assert.equal(f.data.accounts.length, 2);
	await assert.rejects(f.auth.access({ accountId: first }), { code: "ACCOUNT_CHANGED" });
	assert.equal((await f.auth.access()).accountId, "other");
	assert.deepEqual(await f.auth.logout(second), { revoked: true });
	assert.equal(f.calls.at(-1).url, base + "/oauth/revoke");
	assert.equal(f.data.activeId, null);
	assert.equal(f.data.accounts[1].codex, undefined);
	assert.equal(await f.signIn(second), second);
});

test("过期、取消和并发换号后拒绝旧授权结果，设备码只允许一次交换", async () => {
	const f = fixture();
	f.reply = () => response({ ...login, expires_in: 30 });
	await f.auth.start();
	f.tick(30000);
	assert.equal(f.auth.pending(), null);
	await assert.rejects(f.auth.poll(), { code: "DEVICE_EXPIRED" });
	assert.equal(f.calls.length, 1);
	await f.auth.start();
	f.auth.cancel();
	await assert.rejects(f.auth.poll(), { code: "DEVICE_EXPIRED" });
	await f.auth.start();
	f.tick();
	f.reply = () => {
		f.data.activeId = null;
		return response(code);
	};
	await assert.rejects(f.auth.poll(), { code: "DEVICE_EXPIRED" });
	assert.equal(f.data.accounts.length, 1);
	const g = fixture();
	await g.auth.start();
	g.tick();
	const normal = g.reply;
	let finish;
	g.reply = req => req.url.endsWith("/oauth/token") ? new Promise(resolve => { finish = resolve; }) : normal(req);
	const poll = g.auth.poll();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal((await g.auth.poll()).completed, false);
	g.auth.cancel();
	finish(response(tokens()));
	await assert.rejects(poll, { code: "DEVICE_EXPIRED" });
	assert.equal(g.calls.filter(c => c.url.endsWith("/oauth/token")).length, 1);
	assert.deepEqual(g.data, state());
});

test("缺失工作区、签名验证失败、非预期凭据均不授权，临时错误不暴露回包", async () => {
	for (const verify of [() => ({ sub: "test" }), () => { throw new Error("private-signature"); }]) {
		const f = fixture();
		f.verify = verify;
		await assert.rejects(f.signIn(), { code: "AUTH_INVALID" });
		assert.deepEqual(f.data, state());
	}
	const f = fixture();
	await assert.rejects(f.auth.start({ accountId: "legacy" }), { code: "ACCOUNT_CHANGED" });
	f.reply = () => response({ ...login, user_code: "<script>" });
	await assert.rejects(f.auth.start(), { code: "AUTH_INVALID" });
	f.reply = () => response(login);
	await f.auth.start();
	f.tick();
	f.reply = () => { throw new Error("private-network"); };
	await assert.rejects(f.auth.poll(), err => err.code === "AUTH_NETWORK" && !err.message.includes("private"));
	assert.equal(f.auth.pending().interval, 3);
	f.tick();
	f.reply = req => req.url === device + "token" ? response(code) : response({ error: { message: "private" } }, 502);
	await assert.rejects(f.auth.poll(), { code: "AUTH_NETWORK" });
	assert.equal(f.auth.pending(), null);
	assert.deepEqual(f.data, state());
});

test("预先刷新、并发刷新及 401 强制刷新保持账号一致，失效令牌停止使用", async () => {
	const f = fixture();
	const id = await f.signIn();
	let count = 1;
	f.reply = () => response(tokens(++count));
	f.tick(3480000);
	const both = await Promise.all([f.auth.access(), createDeviceAuth(f.deps).access()]);
	assert.deepEqual(both.map(r => r.token), ["access-2", "access-2"]);
	assert.deepEqual(JSON.parse(f.calls.at(-1).body), { client_id: client, refresh_token: "refresh-1", grant_type: "refresh_token" });
	assert.equal((await f.auth.access({ force: true, previousToken: "access-1" })).token, "access-2");
	assert.equal((await f.auth.access({ force: true, previousToken: "access-2" })).token, "access-3");
	f.verify = () => ({ sub: "other", [namespace]: { chatgpt_account_id: workspace } });
	await assert.rejects(f.auth.access({ force: true }), { code: "AUTH_INVALID" });
	assert.equal(f.data.accounts[1].codex.access, "access-3");
	f.reply = () => response({ error: "invalid_grant" }, 400);
	await assert.rejects(f.auth.access({ accountId: id, force: true }), { code: "SIGN_IN_REQUIRED" });
	assert.equal(f.data.activeId, null);
	assert.equal(f.data.accounts[1].codex, undefined);
	assert.deepEqual(f.data.accounts[0], web);
});

test("退出或切号期间的刷新结果不能恢复旧会话或跨账号返回令牌，撤销失败仍清除本机凭证", async () => {
	for (const logout of [true, false]) {
		const f = fixture();
		const id = await f.signIn();
		f.reply = async req => {
			if (req.url === base + "/oauth/revoke") return response(null, 503);
			if (logout) assert.deepEqual(await f.auth.logout(id), { revoked: false });
			else f.data.activeId = web.id;
			return response(tokens(2));
		};
		await assert.rejects(f.auth.access({ force: true }), { code: "ACCOUNT_CHANGED" });
		assert.equal(f.data.accounts[1].codex?.access, logout ? undefined : "access-2");
		assert.equal(f.data.activeId, logout ? null : web.id);
	}
});

test("Codex 使用访问令牌中的到期时间，拒绝冲突工作区，写入失败不继续授权", async () => {
	const f = fixture();
	const normal = f.reply;
	const jwt = id => "header." + Buffer.from(JSON.stringify({ exp: Math.floor(f.now() / 1000) + 800, [namespace]: { chatgpt_account_id: id } })).toString("base64url") + ".sig";
	f.reply = req => req.url === base + "/oauth/token" ? response({ ...tokens(), access_token: jwt("other") }) : normal(req);
	await assert.rejects(f.signIn(), { code: "AUTH_INVALID" });
	f.reply = req => req.url === base + "/oauth/token" ? response({ ...tokens(), access_token: jwt(workspace), expires_in: undefined }) : normal(req);
	await f.signIn();
	assert.equal(f.data.accounts[1].codex.expiresAt, Math.floor(f.now() / 1000) * 1000 + 800000);
	const auth = createDeviceAuth({ ...f.deps, write: () => false });
	await assert.rejects(auth.start(), { code: "AUTH_STORAGE" });
});

test("设备码完整换码使用 Codex 的公开客户端验签，拒绝把其他应用的签名身份当作本机 Codex 会话", async () => {
	const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
	const meta = { alg: "RS256", kid: "temporary" };
	const key = { ...publicKey.export({ format: "jwk" }), ...meta };
	const iat = Math.floor(Date.now() / 1000);
	const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
	const f = fixture();
	const normal = f.reply;
	f.verify = createVerifier({ request: opts => {
		assert.equal(opts.method, "GET");
		assert.equal(opts.url, base + "/.well-known/jwks.json");
		return response({ keys: [key] });
	} });
	for (const aud of ["oaiapp_other", client]) {
		const claims = { iss: base, aud, iat, exp: iat + 600, sub: "user", [namespace]: { chatgpt_account_id: workspace } };
		const data = encode(meta) + "." + encode(claims);
		const signed = data + "." + sign("RSA-SHA256", Buffer.from(data), privateKey).toString("base64url");
		f.reply = req => req.url === base + "/oauth/token" ? response({ ...tokens(), id_token: signed }) : normal(req);
		if (aud === client) {
			await f.signIn();
			assert.equal((await f.auth.access()).accountId, workspace);
			assert.ok(!JSON.stringify(f.data).includes(signed));
		} else {
			await assert.rejects(f.signIn(), { code: "AUTH_INVALID" });
			assert.deepEqual(f.data, state());
		}
	}
});
