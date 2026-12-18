import { base64ToBytes } from "../bytes.mjs";
import { inspectImage, publishImage, publishedImage } from "../image.mjs";
import { loadImage } from "../state.mjs";
import { validPhoto } from "./photo.mjs";

const USAGE = "https://chatgpt.com/backend-api/wham/usage";
const DRAW = "https://chatgpt.com/backend-api/codex/responses";
const LAST = "SiriLLMCodexImage_";
const INVALID = "没有收到完整图片，请检查所选模型和绘图权限。";
const CHANGED = "订阅账号已切换或退出，请刷新状态。";
const fail = message => { throw new Error(message); };

export function usageText(data) {
	const plan = typeof data?.plan_type === "string" && /^(free|go|plus|pro|team|business|enterprise|edu)$/i.test(data.plan_type) ? data.plan_type : "";
	const limit = data?.rate_limit;
	const rows = [];
	for (const [w, fallback] of [[limit?.primary_window, "主窗口"], [limit?.secondary_window, "次窗口"]]) {
		if (!Number.isFinite(w?.used_percent) || w.used_percent < 0 || w.used_percent > 100) continue;
		const seconds = w.limit_window_seconds;
		const span = !Number.isInteger(seconds) || seconds <= 0 ? fallback : seconds % 86400 === 0 ? seconds / 86400 + "天" : seconds % 3600 === 0 ? seconds / 3600 + "小时" : fallback;
		rows.push(span + "剩余 " + Math.round((100 - w.used_percent) * 10) / 10 + "%");
	}
	if (limit?.limit_reached === true) rows.push("已达上限");
	if (!rows.length) return undefined;
	return [plan && plan[0].toUpperCase() + plan.slice(1).toLowerCase(), ...rows].filter(Boolean).join(" · ");
}

// 只取最终图片，忽略局部预览、旁白及工具参数。流意外中断不自动重发计费请求。
export function imageResult(stream) {
	if (typeof stream !== "string" || stream.length > 25_000_000) fail(INVALID);
	let result, completed = false;
	function accept(item) {
		if (item?.type !== "image_generation_call" || (item.status && item.status !== "completed") || typeof item.result !== "string" || !item.result) return;
		if (result && result !== item.result) fail(INVALID);
		result = item.result;
	}
	for (let start = 0; start < stream.length;) {
		let end = stream.indexOf("\n", start);
		if (end < 0) end = stream.length;
		const line = stream.slice(start, end).trim();
		start = end + 1;
		if (!line.startsWith("data:")) continue;
		const data = line.slice(5).trim();
		if (!data || data === "[DONE]") continue;
		let event;
		try { event = JSON.parse(data); } catch { fail(INVALID); }
		if (completed || event?.error || event?.response?.error || ["error", "response.failed", "response.incomplete", "response.cancelled"].includes(event?.type)) fail(INVALID);
		if (event?.type === "response.output_item.done") accept(event.item);
		if (event?.type === "response.completed") {
			if (event.response?.status !== "completed") fail(INVALID);
			completed = true;
			if (Array.isArray(event.response.output)) event.response.output.forEach(accept);
		}
	}
	if (!completed || !result || result.length > 12_000_000 || result.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(result)) fail(INVALID);
	return result;
}

function checked(b64) {
	const bytes = base64ToBytes(b64);
	const info = inspectImage(bytes);
	if (!info.width || !info.height || !validPhoto({ type: "image", mime: info.mime, data: b64 }, 12_000_000)) fail(INVALID);
	return { bytes, info };
}

export function createCodexTools({ device, status, request, storage, listModels }) {
	function active(id) {
		const state = status();
		if (!id || id !== state.activeId || !state.accounts.some(a => a.id === id && a.kind === "codex" && a.enabled)) fail(CHANGED);
	}
	async function send(id, deadline, body) {
		let previousToken;
		for (let attempt = 0; attempt < 2; attempt++) {
			active(id);
			const { token, accountId } = await device.access({ accountId: id, force: !!attempt, previousToken });
			active(id);
			if (!token || !accountId || token === previousToken) fail("请重新进行 Codex 设备码登录。");
			const timeout = Math.floor((deadline - Date.now()) / 1000);
			if (timeout <= 0) fail("请求超时。");
			let response;
			try {
				response = await request({
					url: body ? DRAW : USAGE, method: body ? "POST" : "GET", timeout,
					headers: { Authorization: "Bearer " + token, "ChatGPT-Account-Id": accountId,
						"User-Agent": "SiriLLM/1.0 (Surge)", originator: "siri_llm",
						Accept: body ? "text/event-stream" : "application/json", ...(body && { "Content-Type": "application/json" }) },
					...(body && { body: JSON.stringify(body) }),
					"auto-redirect": false, "auto-cookie": false, redirection: false,
				});
			} catch {
				fail(body ? "绘图连接中断，任务可能已计入额度，未自动重试。" : "无法查询 Codex 额度。");
			}
			active(id);
			if (response?.status === 200) return response.body;
			if (response?.status === 429) fail("Codex 已达到额度或频率限制。");
			if (response?.status !== 401) fail(body ? "Codex 直连绘图失败，请检查模型与权限。" : "无法查询 Codex 额度。");
			previousToken = token;
		}
		fail("请重新进行 Codex 设备码登录。");
	}
	async function usage(id, seconds = 8) {
		const raw = await send(id, Date.now() + seconds * 1000, null);
		try { return usageText(JSON.parse(raw)); } catch { return undefined; }
	}
	async function draw(config, id, { operation, prompt, photos = [] }, seconds) {
		active(id);
		const deadline = Date.now() + seconds * 1000;
		const key = LAST + id;
		const latest = () => {
			const ref = storage.read(key);
			const image = /^[a-f0-9]{32}$/.test(ref || "") && loadImage(ref);
			if (!image?.b64) fail("当前账号没有可用的直连图片，请先画一张。");
			return { ...image, ref };
		};
		if (operation === "latest") {
			const { b64, ref } = latest();
			const { bytes, info } = checked(b64);
			return { ...info, size: bytes.length, b64, published: publishedImage(ref, info) };
		}
		if (!["generate", "edit"].includes(operation) || typeof prompt !== "string" || !prompt.trim() || prompt.length > 2000) fail("请提供 1 到 2000 字的绘图描述。");
		const content = [{ type: "input_text", text: prompt }];
		if (operation === "edit") {
			if (photos.length > 1 || (photos.length && !validPhoto(photos[0]))) fail("改图时请只附一张 JPEG、PNG 或静态 WebP 图片。");
			const previous = photos.length ? null : latest();
			const photo = photos[0] ?? { type: "image", mime: previous.mime, data: previous.b64 };
			if (!validPhoto(photo, 12_000_000)) fail("上一张图片无效，请重新附图。");
			content.push({ type: "input_image", image_url: "data:" + photo.mime + ";base64," + photo.data, detail: "auto" });
		} else if (photos.length) fail("使用照片作为参考时，请以「改图」开头。");
		let model = config.model;
		if (model === "auto") {
			const models = await listModels({ timeout: Math.min(seconds, 12) });
			model = models.find(m => m.slug === "gpt-6.2-sol")?.slug ?? models[0]?.slug;
		}
		if (!model || !/^[\w.-][\w.:-]{0,127}$/.test(model)) fail("请先选择支持绘图的模型。");
		const b64 = imageResult(await send(id, deadline, {
			model, instructions: "Use the built-in image_generation tool once to " + (operation === "edit" ? "edit the supplied image." : "create a single image.") + " Do not use any other tools.",
			input: [{ type: "message", role: "user", content }],
			tools: [{ type: "image_generation", output_format: "png" }], store: false, stream: true,
		}));
		active(id);
		const { bytes, info } = checked(b64);
		const published = publishImage(bytes);
		if (!storage.write(published.id, key)) storage.write("", key);
		return { ...info, size: bytes.length, model, b64, published };
	}
	return { usage, draw, clearDrawing: id => storage.write("", LAST + id) };
}
