import { PROVIDERS } from "../providers.mjs";

// 只有独立的 Surge 模块会注入宿主。其他平台与原版模块不显示此服务商。
export let phonePlan;
export function registerPhonePlan(plan) {
	phonePlan = plan;
	// 只在本机订阅入口替换桥接服务商，独立的普通版保留原来的注册表。
	delete PROVIDERS.codex;
	PROVIDERS.siwc = { label: "ChatGPT 订阅", arg: "Siwc", format: "siwc", model: "auto", vision: true, site: "https://chatgpt.com" };
}

export const isSubscription = name => name === "siwc" || name === "codex";

// 只用设备上随机生成的账号编号隔离面板选择，不保存邮箱、访问令牌或服务端账号标识。
export const phoneModelKey = (id = "") => "SiwcModel@" + id;

// 面板只交换当前账号的型号与档位。落盘时另加本机账号编号，避免与 API 版 ThinkingLevel 共用。
export const effortField = "SiwcEffort:";
export const phoneEffortKey = (id = "", model = "") => "SiwcEffort@" + (id ? id + "@" + model : "");

export const nativeKey = (id = "") => "SiwcNativeImage@" + id;

export function nativeImageConfig(args) {
	const state = phonePlan?.status();
	const id = state?.activeId;
	if (id && args[nativeKey(id)] === "1" && state.accounts.some(a => a.id === id && a.kind === "codex" && a.enabled)) {
		return { ok: true, provider: "codex-image", label: "Codex 直连", model: args[phoneModelKey(id)] || "auto" };
	}
	return null;
}
