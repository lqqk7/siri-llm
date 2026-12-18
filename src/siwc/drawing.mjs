import { phonePlan } from "./runtime.mjs";

// 仅匹配当前用户消息开头的口令，不让对话模型自行发起绘图。
export function imageCommand(message) {
	if (message?.role !== "user") return null;
	const text = message.parts.filter(p => p.type === "text").map(p => p.text).join("\n").trim();
	const command = text.replace(new RegExp("^(?:请)?(?:帮我|给我|麻烦你)?\\s*"), "");
	if (new RegExp("^查看(?:刚才的图|最近一张(?:图|图片)?)[。！!？?]*$").test(command)) return { operation: "latest" };
	const match = new RegExp("^(改图(?=[\\s，,:：把请将给换让去加改])|生图(?=[\\s，,:：])|画一[张幅个只]|(?:生成|绘制)一[张幅](?:图片|图像|照片|图)?)[\\s，,:：]*(.*)$", "s").exec(command);
	if (!match) return null;
	const photos = message.parts.filter(p => p.type === "image");
	return { operation: match[1] === "改图" ? "edit" : "generate", prompt: match[2].trim(), photos };
}

export async function siriImageJob(cfg, command) {
	try {
		if (!cfg.image.ok) throw new Error(cfg.image.error);
		const result = await phonePlan.draw(cfg.image, cfg.accountId, command, Math.min(90, cfg.timeout));
		return { ok: true, kind: "image", text: "图片已完成。", image: { ...result.published, prompt: command.prompt || "最近一张图" } };
	} catch (error) {
		return { ok: false, kind: "image", text: "绘图失败\n" + error.message, error: error.message };
	}
}
