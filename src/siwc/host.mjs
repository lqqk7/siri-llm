import { forgetSubscriptionHistory } from "../session.mjs";
import { createVerifier, random, sha256 } from "./crypto.mjs";
import { createDeviceAuth } from "./device-auth.mjs";
import { createCodexTools } from "./codex-tools.mjs";
import { createInference } from "./inference.mjs";

export const ORIGIN = "http://127.0.0.1:6152";
export const PANEL = ORIGIN + "/siri-llm/";
const RECEIPT = "SiriLLMAccountReceipt";
export const LOCAL_PATTERN = String.raw`^http:\/\/127\.0\.0\.1:6152\/siri-llm\/(?:action)?$`;
const paths = {
	GET: /^https:\/\/(?:auth\.openai\.com\/\.well-known\/jwks\.json|chatgpt\.com\/backend-api\/(?:codex\/models\?client_version=0\.178\.0|wham\/usage))$/,
	POST: /^https:\/\/(?:auth\.openai\.com\/(?:oauth\/(?:token|revoke)|api\/accounts\/deviceauth\/(?:usercode|token))|chatgpt\.com\/backend-api\/codex\/responses)$/,
};

// 直接使用 Surge 的请求接口。禁用重定向、自动 Cookie 和第三方提供商自定义请求头。
export function request({ url, method, headers, body, timeout }) {
	return new Promise((resolve, reject) => {
		const fail = () => reject(new Error("OpenAI 请求失败。"));
		if (!Object.hasOwn(paths, method) || !paths[method].test(url)) return fail();
		try {
			globalThis.$httpClient[method.toLowerCase()]({
				url, headers, ...(body && { body }), timeout, "auto-redirect": false, "auto-cookie": false, insecure: false,
			}, (err, response, text) => {
				if (err || !response) return fail();
				resolve({ status: Number(response.status ?? response.statusCode), body: text ?? "" });
			});
		} catch {
			fail();
		}
	});
}

// 无显式键时，Surge 使用当前脚本路径的专属存储项。各个入口必须使用同一个 script-path。
// 不向面板发送令牌，不写入通用设置、浏览器存储或共享配置。
export function createHost(storage = globalThis.$persistentStore, send = request) {
	function read() {
		const raw = storage.read();
		if (raw == null || raw === "") return null;
		const saved = JSON.parse(raw);
		if (!Array.isArray(saved?.accounts)) throw new Error("登录存储无法读取。");
		return saved;
	}
	function write(data) {
		if (!storage.write(JSON.stringify(data))) throw new Error("无法在本机保存授权。");
	}
	const common = { read, write, request: send, random, verify: createVerifier({ request: send }) };
	const device = createDeviceAuth(common);
	const inference = createInference({ auth: { status }, codex: device, request: send });
	const tools = createCodexTools({ device, status, request: send, storage, listModels: inference.listModels });

	// 同源面板用短期防伪令牌。与 OpenAI 签发的令牌完全独立。
	function pageTicket(candidate) {
		const data = read() ?? { accounts: [], activeId: null };
		const now = Date.now();
		const live = data.page && now >= data.page.created && now - data.page.created < 900_000;
		if (candidate !== undefined) return !!live && !!candidate && candidate === data.page.id;
		if (live) return data.page.id;
		data.page = { id: random(24), created: now };
		write(data);
		return data.page.id;
	}

	async function action({ kind, accountId }) {
		try {
			if (kind === "device-start") return { ok: true, ...await device.start({ accountId }) };
			if (kind === "device-poll") return { ok: true, ...await device.poll() };
			if (kind === "device-cancel") {
				device.cancel();
				return { ok: true };
			}
			if (typeof accountId === "string" && (kind === "select" || kind === "logout")) {
				if (kind === "select") {
					const data = read();
					if (!data?.accounts.some(a => a.id === accountId && a.kind === "codex" && a.codex)) return { ok: false, error: "请重新登录。" };
					data.activeId = accountId;
					delete data.devicePending;
					write(data);
					return { ok: true, status: status() };
				}
				const { revoked } = await device.logout(accountId);
				tools.clearDrawing(accountId);
				return { ok: true, status: { ...status(), revoked, historyCleared: forgetSubscriptionHistory(accountId) } };
			}
		} catch (error) {
			if (typeof kind === "string" && kind.startsWith("device-") && ["AUTH_INVALID", "DEVICE_EXPIRED", "ACCOUNT_CHANGED", "AUTH_STORAGE", "AUTH_NETWORK"].includes(error.code)) {
				return { ok: false, error: error.message, ...(kind === "device-poll" && !status().devicePending && { expired: true }) };
			}
			return { ok: false, error: error.code === "AUTH_BUSY" ? "订阅正在续期，请稍后重试。" : "操作失败。请确认在新版 Surge 中运行并检查本机存储。" };
		}
		return { ok: false, error: "登录操作无效。" };
	}

	function status() {
		try {
			const devicePending = device.pending();
			const data = read() ?? { accounts: [], activeId: null };
			const accounts = data.accounts.filter(a => a.kind === "codex").map(({ id, label, kind, codex }) => ({
				id, label, kind, signedIn: !!codex, enabled: !!codex, expiresAt: codex?.expiresAt ?? 0,
			}));
			const activeId = accounts.find(a => a.id === data.activeId && a.enabled)?.id ?? null;
			return { accounts, activeId, ...(devicePending && { devicePending }) };
		} catch {
			return { accounts: [], activeId: null, unavailable: true };
		}
	}
	// 只记录账号接口生成过哪一版名称，不存千问 ID、请求头或名称明文。
	// 这不是 iOS 已更新界面的证明，诊断存储失败也不能阻断账号响应。
	const tag = (id, name) => sha256(JSON.stringify([id, name]));
	function recordName(id, name, identified) {
		try {
			storage.write(id ? (identified ? "sent:" : "unknown:") + tag(id, name) : "", RECEIPT);
		} catch {}
	}
	function nameStatus(id, name) {
		try {
			const receipt = storage.read(RECEIPT);
			const current = tag(id, name);
			if (receipt === "sent:" + current) return "sent";
			if (receipt === "unknown:" + current) return "unknown";
			return "pending";
		} catch {
			return "unavailable";
		}
	}
	return { ...inference, usage: tools.usage, draw: tools.draw, status, action, pageTicket, recordName, nameStatus };
}
