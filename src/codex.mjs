/** 仅保存在本机设置面板，不进入代理工具的模块参数和分享链接。 */
export const CODEX_DEFAULTS = { CodexURL: "http://127.0.0.1:8765/v1", CodexModel: "auto", CodexKey: "" };
export const CODEX_URL_ERROR = "请填本机回环地址，或受信任的内网 HTTPS 地址，路径仅支持 /v1。";
export const CODEX_KEY_ERROR = "请填写 Mac 上 npm run chatgpt:pair 显示的 43 位配对密钥。请勿填写 OpenAI API Key 或登录令牌。";
export const validPairingKey = value => /^(?!sk-)[A-Za-z0-9_-]{43}$/.test(value);

/** 代理工具的脚本环境不一定提供 URL。只接受规范地址，避免用户信息、转义字符、意外路径等改变请求目标。 */
export function normalizeCodexURL(raw) {
	const text = raw.trim() || CODEX_DEFAULTS.CodexURL;
	const match = /^(https?):\/\/(\[::1\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?(?:\/v1)?\/?$/i.exec(text);
	if (!match) return "";
	const [, scheme, host, port] = match.map(s => s?.toLowerCase());
	if (host.length > 253 || Number(port) > 65535) return "";
	const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
	if (!loopback) {
		if (scheme !== "https") return "";
		const labels = host.split(".");
		const domain = /\.(?:local|home\.arpa|ts\.net)$/.test(host) && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
		const [a, b] = labels.map(Number);
		const ip = labels.length === 4 && labels.every(s => /^(?:0|[1-9]\d{0,2})$/.test(s) && Number(s) <= 255);
		const privateIP = ip && (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
		if (!domain && !privateIP) return "";
	}
	return `${scheme}://${host}${port ? ":" + port : ""}/v1`;
}
