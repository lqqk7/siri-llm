import { base64ToBytes } from "../bytes.mjs";
import { sha256 } from "./crypto.mjs";

// Codex 的设备授权与开放应用登录使用不同的公开客户端、授权端点和令牌。
// https://github.com/openai/codex/blob/main/codex-rs/login/src/device_code_auth.rs
// https://github.com/openai/codex/blob/main/codex-rs/login/src/auth/manager.rs
const ISSUER = "https://auth.openai.com";
const CLIENT = "app_EMoamEEZ73f0CkXaXp7hrann";
const DEVICE = "/api/accounts/deviceauth/";
const TTL = 15 * 60_000;
const AUTH_CLAIM = "https://api.openai.com/auth";
const terminal = new Set(["invalid_grant", "invalid_refresh_token", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused", "token_expired"]);
const error = (code, message) => Object.assign(new Error(message), { code });
const invalid = () => error("AUTH_INVALID", "Codex 授权验证失败，请重新申请设备码。");
const expired = () => error("DEVICE_EXPIRED", "设备码已失效或取消，请重新申请。");
const changed = () => error("ACCOUNT_CHANGED", "账号或登录状态已变化，请刷新页面。");
const network = () => error("AUTH_NETWORK", "Codex 授权服务暂时不可用，请稍后重试。");
const storage = () => error("AUTH_STORAGE", "无法读写本机授权。");
const login = () => error("SIGN_IN_REQUIRED", "请重新使用设备码登录 Codex。");
const busy = () => error("AUTH_BUSY", "Codex 订阅正在续期，请稍后重试。");
const present = s => typeof s === "string" && /^[\x21-\x7e]{1,32768}$/.test(s);
const find = (data, id) => data.accounts.find(a => a.id === id && a.kind === "codex");
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// 只用于提前续期及拒绝冲突声明。账号归属由验证签名后的 ID 令牌确定。
function hints(token) {
	const parts = token.split(".");
	if (parts.length !== 3 || !/^[\w-]+$/.test(parts[1])) return {};
	try {
		return JSON.parse(new TextDecoder().decode(base64ToBytes(parts[1]))) ?? {};
	} catch {
		return {};
	}
}

export function createDeviceAuth({ read, write, request, random, verify, now = Date.now, sleep = wait }) {
	function load() {
		try {
			const data = read() ?? { accounts: [], activeId: null };
			if (!Array.isArray(data.accounts)) throw storage();
			return JSON.parse(JSON.stringify(data));
		} catch {
			throw storage();
		}
	}
	function save(data) {
		try {
			if (write(data) === false) throw storage();
		} catch {
			throw storage();
		}
	}

	// 严禁将上游错误正文、凭据、设备授权 ID 发给网页或日志。
	async function post(path, body, form = false) {
		let response;
		try {
			response = await request({
				url: ISSUER + path, method: "POST", timeout: 12, "auto-redirect": false, "auto-cookie": false, redirection: false,
				headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json", Accept: "application/json" },
				body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
			});
		} catch {
			throw network();
		}
		const status = response?.status;
		if (path === DEVICE + "token" && [403, 404].includes(status)) return null;
		if (!status || status >= 500 || status === 429) throw network();
		if (path === "/oauth/revoke") return status >= 200 && status < 300;
		let value;
		try { value = JSON.parse(response.body); } catch { throw invalid(); }
		if (status !== 200 || !value || value.error) {
			if (body.grant_type === "refresh_token" && terminal.has(value?.error?.code ?? value?.error)) throw login();
			throw invalid();
		}
		return value;
	}

	async function session(reply, previous) {
		const access = reply.access_token;
		const refresh = reply.refresh_token ?? previous?.refresh;
		if (!present(access) || !present(refresh) || (reply.token_type != null && !/^bearer$/i.test(reply.token_type))) throw invalid();
		let accountId = previous?.accountId, identity = previous?.identity;
		if (!previous || reply.id_token != null) {
			if (!present(reply.id_token)) throw invalid();
			let claims;
			try { claims = await verify(reply.id_token, { clientId: CLIENT }); } catch { throw invalid(); }
			accountId = claims?.[AUTH_CLAIM]?.chatgpt_account_id;
			if (!present(claims?.sub) || typeof accountId !== "string" || !/^[\w-]{1,180}$/.test(accountId)) throw invalid();
			identity = sha256(JSON.stringify([claims.sub, accountId]));
			if (previous && previous.identity !== identity) throw invalid();
		}
		const info = hints(access);
		const workspace = info[AUTH_CLAIM]?.chatgpt_account_id;
		if (workspace != null && workspace !== accountId) throw invalid();
		const ttl = Number(reply.expires_in);
		const expiresAt = Math.min(info.exp == null ? Infinity : info.exp * 1000, Number.isFinite(ttl) ? now() + ttl * 1000 : Infinity);
		if (!Number.isSafeInteger(expiresAt) || expiresAt <= now()) throw invalid();
		return { access, refresh, accountId, identity, expiresAt, refreshAt: expiresAt - Math.min(120_000, (expiresAt - now()) / 2) };
	}

	function fresh(p, data) {
		return p && p.activeId === data.activeId && p.created <= now() && now() < p.expiresAt;
	}
	function latest(ticket) {
		const data = load();
		if (ticket !== data.devicePending?.ticket || !fresh(data.devicePending, data)) throw expired();
		return data;
	}
	// 仅发起登录的操作返回一次人机核对码，刷新页面或其他面板只看到等待状态。
	const schedule = ({ interval, expiresAt }) => ({ interval, expiresAt });
	function pending() {
		const data = load();
		const p = data.devicePending;
		return fresh(p, data) && p.userCode ? schedule(p) : null;
	}
	function cancel(ticket) {
		const data = load();
		if (!data.devicePending || (ticket !== undefined && ticket !== data.devicePending.ticket)) return;
		delete data.devicePending;
		save(data);
	}

	async function start({ accountId } = {}) {
		const data = load();
		if (accountId !== undefined && !find(data, accountId)) throw changed();
		const ticket = random(20);
		const created = now();
		delete data.check;
		delete data.pending;
		data.devicePending = { ticket, accountId, activeId: data.activeId, created, expiresAt: created + TTL };
		save(data);
		try {
			const result = await post(DEVICE + "usercode", { client_id: CLIENT });
			const userCode = result.user_code ?? result.usercode;
			const interval = Number(result.interval ?? 5);
			if (!present(result.device_auth_id) || typeof userCode !== "string" || !/^[a-zA-Z0-9-]{4,32}$/.test(userCode)) throw invalid();
			if (!Number.isInteger(interval) || interval < 1 || interval > 900) throw invalid();
			const current = latest(ticket);
			const p = current.devicePending;
			if (result.expires_in != null) {
				p.expiresAt = Math.min(p.expiresAt, created + Number(result.expires_in) * 1000);
				if (!Number.isSafeInteger(p.expiresAt) || p.expiresAt <= now()) throw expired();
			}
			Object.assign(p, { userCode, interval, deviceId: result.device_auth_id, next: now() + interval * 1000 });
			save(current);
			return { userCode, ...schedule(p) };
		} catch (cause) {
			cancel(ticket);
			throw cause;
		}
	}

	async function poll() {
		const data = load();
		const p = data.devicePending;
		if (!fresh(p, data) || !p.deviceId) {
			if (p && !fresh(p, data)) cancel(p.ticket);
			throw expired();
		}
		const waiting = () => ({ completed: false, interval: Math.max(1, Math.ceil((p.next - now()) / 1000)), expiresAt: p.expiresAt });
		if (p.next > now() || p.owner) return waiting();
		const owner = random(16);
		p.next = now() + p.interval * 1000;
		p.owner = owner;
		save(data);
		const current = () => {
			const freshData = latest(p.ticket);
			if (freshData.devicePending.owner !== owner) throw changed();
			return freshData;
		};
		let consuming = false;
		try {
			const code = await post(DEVICE + "token", { device_auth_id: p.deviceId, user_code: p.userCode });
			const checked = current();
			if (!code) {
				delete checked.devicePending.owner;
				save(checked);
				return waiting();
			}
			if (!present(code.authorization_code) || !present(code.code_verifier)) throw invalid();
			// 一次性授权码不得在超时后自动重发。
			consuming = true;
			const reply = await post("/oauth/token", {
				grant_type: "authorization_code", client_id: CLIENT, redirect_uri: ISSUER + "/deviceauth/callback",
				code: code.authorization_code, code_verifier: code.code_verifier,
			}, true);
			current();
			const credentials = await session(reply);
			const result = current();
			let account = result.accounts.find(a => a.kind === "codex" && a.deviceIdentity === credentials.identity);
			if (p.accountId && p.accountId !== account?.id) throw changed();
			if (!account) {
				account = { id: random(16), label: "Codex · 账号 " + (result.accounts.length + 1), kind: "codex", deviceIdentity: credentials.identity };
				result.accounts.push(account);
			}
			account.codex = credentials;
			delete account.lease;
			result.activeId = account.id;
			delete result.devicePending;
			save(result);
			return { completed: true };
		} catch (cause) {
			const latestData = load();
			const active = latestData.devicePending;
			if (active?.ticket === p.ticket && active.owner === owner) {
				if (cause.code === "AUTH_NETWORK" && !consuming) delete active.owner;
				else delete latestData.devicePending;
				save(latestData);
			}
			throw cause;
		}
	}

	async function refresh(data, account) {
		const previous = account.codex;
		const owner = random(16);
		account.lease = { owner, until: now() + 30_000 };
		save(data);
		const snapshot = () => {
			const latestData = load();
			const current = find(latestData, account.id);
			if (current?.lease?.owner !== owner || current.codex?.refresh !== previous.refresh) throw changed();
			return { latestData, current };
		};
		try {
			await sleep(20);
			if (snapshot().latestData.activeId !== account.id) throw changed();
			const reply = await post("/oauth/token", { grant_type: "refresh_token", client_id: CLIENT, refresh_token: previous.refresh });
			const next = await session(reply, previous);
			const { latestData, current } = snapshot();
			current.codex = next;
			delete current.lease;
			save(latestData);
			return next;
		} catch (cause) {
			const { latestData, current } = snapshot();
			if (cause.code === "SIGN_IN_REQUIRED") {
				delete current.codex;
				if (latestData.activeId === current.id) latestData.activeId = null;
			}
			delete current.lease;
			save(latestData);
			throw cause;
		}
	}

	async function access({ accountId = load().activeId, force = false, previousToken } = {}) {
		for (let n = 0; n < 100; n++) {
			const data = load();
			if (data.activeId !== accountId) throw changed();
			const account = find(data, accountId);
			if (!account?.codex) throw login();
			if (account.lease?.until > now()) {
				await sleep(125);
				continue;
			}
			const old = account.codex;
			if (!present(old.access) || !present(old.accountId) || !Number.isSafeInteger(old.expiresAt)) throw login();
			const renew = now() >= (old.refreshAt ?? old.expiresAt - 120_000) || (force && (!previousToken || previousToken === old.access));
			const value = renew ? await refresh(data, account) : old;
			if (load().activeId !== accountId) throw changed();
			return { token: value.access, accountId: value.accountId };
		}
		throw busy();
	}

	async function logout(id = load().activeId) {
		const data = load();
		const account = find(data, id);
		if (!account) throw changed();
		const token = account.codex?.refresh;
		const rotating = !!account.lease;
		delete account.codex;
		delete account.lease;
		delete data.devicePending;
		if (data.activeId === id) data.activeId = null;
		save(data);
		if (!token) return { revoked: true };
		try {
			const revoked = await post("/oauth/revoke", { token, token_type_hint: "refresh_token", client_id: CLIENT });
			return { revoked: revoked && !rotating };
		} catch {
			return { revoked: false };
		}
	}

	return { start, poll, pending, cancel: () => cancel(), access, logout };
}
