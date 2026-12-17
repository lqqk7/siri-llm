import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { validPairingKey } from "../src/codex.mjs";

const MAX_BYTES = 128 * 1024;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const ROLES = new Set(["system", "developer", "user", "assistant"]);
// 脚本可能带上长度设置。只将清洗后的文本交给 Codex，不接受自定义工具或运行参数。
const FIELDS = new Set(["model", "messages", "stream", "max_tokens", "max_completion_tokens"]);
const FAILURES = {
	SIGN_IN_REQUIRED: [401, "请在 Mac 运行 npm run chatgpt:login，使用 ChatGPT 账号登录。"],
	QUOTA: [429, "ChatGPT 订阅额度不足或请求过于频繁，请稍后再试。"],
	TIMEOUT: [504, "ChatGPT 订阅请求超时，请缩短问题后重试。"],
	UNAVAILABLE: [502, "Mac 上的 Codex 暂时不可用，请检查登录和网络。"],
};

function send(res, status, data) {
	if (res.destroyed || res.writableEnded) return;
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
	res.end(JSON.stringify(data));
}

function fail(res, status, code, message) {
	send(res, status, { error: { code, message } });
}

function backendError(res, code) {
	if (typeof code !== "string" || !Object.hasOwn(FAILURES, code)) return fail(res, 502, "BACKEND_ERROR", "ChatGPT 订阅请求失败，请稍后再试。");
	const [status, message] = FAILURES[code];
	fail(res, status, code, message);
}

function messagesOf(body) {
	if (body?.model !== "auto" || (body.stream !== undefined && body.stream !== false) || Object.keys(body).some(k => !FIELDS.has(k))) return null;
	for (const n of [body.max_tokens, body.max_completion_tokens]) if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) return null;
	if (!Array.isArray(body.messages) || body.messages.length > 80 || body.messages.at(-1)?.role !== "user") return null;
	const messages = [];
	for (const message of body.messages) {
		if (!ROLES.has(message?.role) || Object.keys(message).some(k => k !== "role" && k !== "content")) return null;
		let { content } = message;
		if (Array.isArray(content)) {
			if (!content.every(p => p?.type === "text" && typeof p.text === "string" && Object.keys(p).length === 2)) return null;
			content = content.map(p => p.text).join("\n");
		}
		if (typeof content !== "string" || !content.trim()) return null;
		messages.push({ role: message.role, content });
	}
	return messages;
}

async function readMessages(req, res) {
	const tooLarge = () => fail(res, 413, "TOO_LARGE", "请求超过 128 KiB，请缩短对话。");
	if (Number(req.headers["content-length"]) > MAX_BYTES) return tooLarge();
	const chunks = [];
	let length = 0;
	try {
		for await (const chunk of req.iterator({ destroyOnReturn: false })) {
			length += chunk.length;
			if (length > MAX_BYTES) return tooLarge();
			chunks.push(chunk);
		}
		const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
		const messages = messagesOf(JSON.parse(text));
		if (messages) return messages;
	} catch {
		// 解析异常可能包含原始请求片段，不能返回给客户端。
	}
	fail(res, 400, "BAD_REQUEST", "仅支持 auto 模型的非流式文字对话，最多 80 条，最后一条须为用户消息。");
}

/** 由启动程序绑定回环地址。ask(messages, { signal }) 必须在取消时中止并收尾。 */
export function createBridge({ key, ask, timeoutMs = 55_000 }) {
	if (typeof key !== "string" || !validPairingKey(key)) throw new TypeError("无效的配对密钥。");
	if (typeof ask !== "function" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new TypeError("无效的服务配置。");
	const expected = Buffer.from(`Bearer ${key}`);
	let busy = false;
	const server = createServer({ headersTimeout: 5000, requestTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
		if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return fail(res, 403, "FORBIDDEN", "不允许浏览器跨站请求。");
		const bearer = Buffer.from(req.headers.authorization ?? "");
		if (req.headersDistinct.authorization?.length !== 1 || bearer.length !== expected.length || !timingSafeEqual(bearer, expected)) {
			return fail(res, 401, "UNAUTHORIZED", "请检查 ChatGPT 订阅的配对密钥。");
		}
		if (req.method === "GET" && req.url === "/v1/models") return send(res, 200, { object: "list", data: [{ id: "auto", object: "model" }] });
		if (req.method !== "POST" || req.url !== "/v1/chat/completions") return fail(res, 404, "NOT_FOUND", "接口不存在。");
		if (req.headersDistinct["content-type"]?.length !== 1 || !JSON_TYPE.test(req.headers["content-type"]) || req.headers["content-encoding"] !== undefined) {
			return fail(res, 415, "BAD_FORMAT", "请使用 UTF-8 编码的 JSON 请求。");
		}
		const messages = await readMessages(req, res);
		if (!messages || res.destroyed) return;
		if (busy) return fail(res, 429, "BUSY", "上一条请求还在处理，请稍后再试。");
		busy = true;
		const controller = new AbortController();
		const cancel = () => controller.abort();
		res.once("close", cancel);
		const timer = setTimeout(() => {
			cancel();
			backendError(res, "TIMEOUT");
		}, timeoutMs);
		try {
			const content = await ask(messages, { signal: controller.signal });
			if (typeof content !== "string" || !content.trim()) return fail(res, 502, "EMPTY_REPLY", "ChatGPT 没有返回文字。");
			send(res, 200, {
				id: `chatcmpl-${randomUUID()}`,
				object: "chat.completion",
				created: Math.floor(Date.now() / 1000),
				model: "auto",
				choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
			});
		} catch (error) {
			backendError(res, error?.code);
		} finally {
			clearTimeout(timer);
			res.off("close", cancel);
			busy = false;
		}
	});
	server.maxConnections = 16;
	return server;
}
