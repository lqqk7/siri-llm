// https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference
// 只向官方端点发送此授权的令牌。既不接受自定义地址，也不继承 API 服务商的额外参数。
const ROOT = "https://api.openai.com/v1";
const EXPIRED = Symbol("unauthorized");
const LOGIN = "请检查当前 ChatGPT 账号的登录和订阅授权。";
const INVALID = "ChatGPT 的流式响应格式异常，请重试。";

function fail(message) {
	throw new Error(message);
}

function json(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

// 只解释已知错误码，不将回显的请求体、凭据或服务端诊断交给面板。
function upstreamError(code, status) {
	if (code === "subscription_sharing_usage_limit_exceeded") fail("已达到当前应用或账号的使用限制，请查看 ChatGPT 设置中的用量。");
	if (code === "subscription_sharing_usage_unavailable") fail("暂时无法核对 ChatGPT 用量，请稍后重试。");
	if (code === "subscription_sharing_user_not_eligible" || status === 403) fail("当前账号、工作区或区域不允许使用该 ChatGPT 订阅功能。");
	if (code === "subscription_sharing_unsupported_capability") fail("当前 ChatGPT 订阅不支持这项请求，请检查所选模型。");
	if (code === "subscription_sharing_invalid_user" || status === 401) fail(LOGIN);
	if (status === 429) fail("请求过于频繁或用量受限，请稍后查看 ChatGPT 用量。");
	fail("ChatGPT 请求失败，请稍后重试。");
}

function catalog(body) {
	const rows = json(body)?.models;
	if (!Array.isArray(rows)) fail("ChatGPT 模型列表格式异常。");
	const models = [];
	const seen = new Set();
	for (const row of rows) {
		const { slug, display_name } = row ?? {};
		if (row?.visibility !== "list" || typeof slug !== "string" || !/^[\w.-][\w.:-]{0,127}$/.test(slug) || seen.has(slug)) continue;
		seen.add(slug);
		models.push({ slug, display_name: typeof display_name === "string" && display_name.trim() ? display_name.trim() : slug });
	}
	if (!models.length) fail("当前 ChatGPT 账号没有可用的订阅模型。");
	return models;
}

// Surge 在请求结束后一次交付 SSE。只接受完成回合，不能把失败或断流前的分片当成答案。
function streamText(body) {
	let completed = false, text = "", finalText = "";
	for (const frame of body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n\n")) {
		let name = "";
		const parts = [];
		for (const line of frame.split("\n")) {
			if (line.startsWith("event:")) name = line.slice(6).trim();
			if (line.startsWith("data:")) parts.push(line.slice(5).replace(/^ /, ""));
		}
		if (!parts.length) {
			if (name) fail(INVALID);
			continue;
		}
		const data = parts.join("\n");
		if (data === "[DONE]" && completed) continue;
		const event = json(data);
		const type = event?.type;
		if (completed || typeof type !== "string" || (!type.startsWith("response.") && type !== "error") || (name && name !== "message" && name !== type)) fail(INVALID);
		if (type === "error" || type === "response.failed" || event.error || event.response?.error) {
			upstreamError(event.response?.error?.code ?? event.error?.code ?? event.code);
		}
		if (type === "response.cancelled" || type === "response.incomplete") fail("ChatGPT 未完成回答，请缩短问题后重试。");
		if (type === "response.output_item.added" || type === "response.output_item.done") {
			if (!["reasoning", "message"].includes(event.item?.type)) fail(INVALID);
		}
		if (type === "response.output_text.delta") {
			if (typeof event.delta !== "string") fail(INVALID);
			text += event.delta;
		}
		if (type === "response.completed") {
			const response = event.response;
			if (response?.status !== undefined && response.status !== "completed") fail(INVALID);
			completed = true;
			if (response?.output === undefined) continue;
			if (!Array.isArray(response.output)) fail(INVALID);
			for (const item of response.output) {
				if (item?.type === "reasoning" || (item?.type === "message" && item.phase === "commentary")) continue;
				if (item?.type !== "message" || !Array.isArray(item.content)) fail(INVALID);
				for (const part of item.content) {
					if (part?.type !== "output_text" || typeof part.text !== "string") fail(INVALID);
					finalText += part.text;
				}
			}
			// 终态含完整输出时不拼接重复的 delta，也不把中间说明作为最终答案。
			text = finalText;
		}
	}
	if (!completed) fail("ChatGPT 连接中断，未收到完成事件。");
	if (!text.trim()) fail("ChatGPT 没有返回文字。");
	return text;
}

function textInput(messages) {
	if (!Array.isArray(messages) || messages.at(-1)?.role !== "user") fail("缺少要提交的文字。");
	return messages.map(message => {
		const { role, parts } = message ?? {};
		if (!["user", "assistant"].includes(role) || !Array.isArray(parts) || parts.some(p => p?.type !== "text" || typeof p.text !== "string")) {
			fail("ChatGPT 订阅直连当前仅支持文字对话。");
		}
		const content = parts.map(p => p.text).join("\n");
		if (!content.trim()) fail("对话中存在空消息。");
		return { role, content };
	});
}

/** 每次操作绑定同一账号和令牌。401 只重授权一次，再用新令牌重新获取目录。 */
export function createInference({ auth, request }) {
	async function execute(timeout, question) {
		const deadline = Date.now() + timeout * 1000;
		const accountId = auth.status?.()?.activeId;
		const check = () => {
			if (auth.status && (!accountId || auth.status()?.activeId !== accountId)) fail("ChatGPT 账号已切换或退出，请重新选择账号。");
			const remaining = Math.ceil((deadline - Date.now()) / 1000);
			if (!(remaining > 0)) fail("ChatGPT 请求超时。");
			return remaining;
		};
		let token;
		for (let attempt = 0; attempt < 2; attempt++) {
			check();
			try {
				token = await auth.access({ accountId, ...(attempt && { force: true, previousToken: token }) });
			} catch (error) {
				if (error?.code === "AUTH_BUSY" || error?.code === "AUTH_NETWORK") fail("ChatGPT 授权暂时不可用，请稍后重试。");
				if (error?.code === "PLAN_DISABLED") fail("请在 ChatGPT 登录时授权使用订阅额度。");
				fail(LOGIN);
			}
			if (typeof token !== "string" || !token || /\s/.test(token)) fail(LOGIN);
			const send = async (path, body) => {
				const headers = { Authorization: "Bearer " + token, Accept: body ? "text/event-stream" : "application/json" };
				if (body) headers["Content-Type"] = "application/json";
				const options = {
					url: ROOT + path, method: body ? "POST" : "GET", headers, ...(body && { body: JSON.stringify(body) }),
					timeout: check(), redirection: false, "auto-redirect": false, "auto-cookie": false,
				};
				let response;
				try {
					response = await request(options);
				} catch {
					fail("无法连接 ChatGPT，请检查网络。");
				}
				check();
				if (response?.status === 401 && !attempt) throw EXPIRED;
				if (response?.status !== 200) upstreamError(json(response?.body)?.error?.code, response?.status);
				if (typeof response.body !== "string") fail("ChatGPT 返回内容异常。");
				return response.body;
			};
			try {
				const models = catalog(await send("/models"));
				if (models.some(row => row.slug.includes(token) || row.display_name.includes(token))) fail("ChatGPT 模型列表异常。");
				if (!question) return models;
				const model = question.model === "auto" ? models[0].slug : question.model;
				if (!models.some(row => row.slug === model)) fail("当前 ChatGPT 账号无法使用所选模型，请重新选择。");
				const body = { model, input: question.input, ...(question.system && { instructions: question.system }), store: false, stream: true };
				const text = streamText(await send("/responses", body));
				if (text.includes(token)) fail("ChatGPT 返回内容异常。");
				return { text, toolCalls: [], model };
			} catch (error) {
				if (error !== EXPIRED) throw error;
			}
		}
		fail(LOGIN);
	}

	return {
		listModels: ({ timeout = 15 } = {}) => execute(timeout),
		async ask({ model = "auto", system = "", messages, timeout = 60 }) {
			if (typeof system !== "string") fail("系统提示词格式异常。");
			return execute(timeout, { model, system, input: textInput(messages) });
		},
	};
}
