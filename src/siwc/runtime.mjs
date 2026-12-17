import { PROVIDERS } from "../providers.mjs";

// 只有独立的 Surge 模块会注入宿主。其他平台与原版模块不显示此服务商。
export let phonePlan;
export function registerPhonePlan(plan) {
	phonePlan = plan;
	// 只在本机订阅入口替换桥接服务商，独立的普通版保留原来的注册表。
	delete PROVIDERS.codex;
	PROVIDERS.siwc = { label: "ChatGPT 订阅 · 本机", arg: "Siwc", format: "siwc", model: "auto", vision: true, site: "https://chatgpt.com" };
}

export const isSubscription = name => name === "siwc" || name === "codex";

// 只用设备上随机生成的账号编号隔离面板选择，不保存邮箱、访问令牌或服务端账号标识。
export const phoneModelKey = (id = "") => "SiwcModel@" + id;
