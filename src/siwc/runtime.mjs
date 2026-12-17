import { PROVIDERS } from "../providers.mjs";

// 只有独立的 Surge 模块会注入宿主。其他平台与原版模块不显示此服务商。
export let phonePlan;
export function registerPhonePlan(plan) {
	phonePlan = plan;
	PROVIDERS.siwc = { label: "ChatGPT 订阅 · 本机", arg: "Siwc", format: "siwc", model: "auto", vision: false, site: "https://chatgpt.com" };
}

export const isSubscription = name => name === "siwc" || name === "codex";
