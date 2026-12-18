import { headerOf } from "../headers.mjs";
import { readSettings } from "../settings.mjs";
import { random } from "./crypto.mjs";
import { ORIGIN, PANEL } from "./host.mjs";
import { phoneEffortKey, phoneModelKey } from "./runtime.mjs";

// 这里只提供账号操作及一次固定的用户主动测试。仅使用当前账号的模型选择，不接受自定义提示词或切换 Siri 服务商。
const common = {
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"X-Content-Type-Options": "nosniff",
	"Cross-Origin-Resource-Policy": "same-origin",
};
const response = (status, body, headers = {}) => ({ response: { status, headers: { ...common, ...headers }, body } });
const json = (status, data) => response(status, JSON.stringify(data), { "Content-Type": "application/json; charset=utf-8" });
const deny = () => response(403, "请用本机 Safari 重新打开登录页。", { "Content-Type": "text/plain; charset=utf-8" });
const escape = value => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// 该函数独立序列化进页面，不能闭包引用脚本里的任何凭据。
function browser(ticket, pending) {
	const message = document.querySelector("#message");
	const controls = document.querySelectorAll("button");
	const device = document.querySelector("#device");
	const code = document.querySelector("#device-code");
	const link = document.querySelector("#device-link");
	let busy = false, timer, next = 0;

	function updateControls() {
		controls.forEach(item => {
			const { kind } = item.dataset;
			const deviceControl = kind === "device-cancel" || kind === "device-poll";
			item.disabled = busy || !!pending !== deviceControl;
		});
	}

	// 一个页面只保留一条查询链。Safari 切到官方授权页时暂停，返回后按服务端间隔继续。
	function clearDevice() {
		code.textContent = "";
		device.hidden = true;
		pending = null;
	}
	function schedule(paused = false) {
		if (timer !== undefined) clearTimeout(timer);
		if (!pending || busy) return;
		const now = Date.now();
		if (now >= pending.expiresAt) {
			clearDevice();
			message.textContent = "设备码已过期，请重新发起登录。";
			updateControls();
			return;
		}
		if (!document.hidden) {
			const due = paused ? pending.expiresAt : Math.min(next, pending.expiresAt);
			timer = setTimeout(() => act("device-poll"), Math.max(0, due - now));
		}
	}
	function waitForDevice({ interval, expiresAt, userCode }) {
		pending = { interval, expiresAt };
		code.textContent = userCode || "";
		link.hidden = !userCode;
		device.hidden = false;
		message.textContent = userCode ? "请前往 OpenAI 授权，完成后回到此页。" : "正在等待授权。刷新后不再显示原设备码，若未记下，请取消后重新登录。";
		next = Date.now() + interval * 1000;
	}
	async function act(kind, accountId) {
		if (busy) return;
		if (kind === "device-poll" && (!pending || Date.now() < next || Date.now() >= pending.expiresAt || document.hidden)) {
			schedule();
			return;
		}
		busy = true;
		updateControls();
		if (timer !== undefined) clearTimeout(timer);
		if (kind !== "device-poll") message.textContent = kind === "smoke" ? "正在请求一次简短回复…" : "正在处理…";
		try {
			const res = await fetch("./action", {
				method: "POST", cache: "no-store", credentials: "omit", referrerPolicy: "same-origin", redirect: "error",
				headers: { "Content-Type": "application/json", "X-Siri-Local": ticket },
				body: JSON.stringify({ kind, accountId }),
			});
			if (res.status === 403) {
				message.textContent = "无法验证本机页面，请刷新后再试。";
				return;
			}
			const data = await res.json();
			if (!data.ok) {
				if (kind === "device-poll" && data.expired) clearDevice();
				message.textContent = data.error || "操作失败，请刷新页面。";
				return;
			}
			if (kind === "device-start") {
				waitForDevice(data);
				device.scrollIntoView?.({ block: "nearest" });
				return;
			}
			if (kind === "device-poll" && !data.completed) {
				pending.interval = data.interval || pending.interval;
				next = Date.now() + pending.interval * 1000;
				message.textContent = "等待授权中，完成后将自动刷新。";
				return;
			}
			if (kind === "device-poll" || kind === "device-cancel") {
				clearDevice();
				message.textContent = kind === "device-poll" ? "授权完成。" : "已取消设备码登录。";
				location.reload();
				return;
			}
			if (kind === "smoke") {
				message.textContent = (data.passed ? "测试通过，收到 OK" : "收到回复，但内容不符合预期") + " · " + (data.servedModel || data.model);
				return;
			}
			if (kind === "logout" && !data.status.historyCleared) alert("已退出，清除本机临时对话失败，请检查 Surge 存储。");
			if (kind === "logout" && !data.status.revoked) alert("已在本机退出，未确认远端撤销。请在 ChatGPT 设置中断开本应用。");
			location.reload();
		} catch {
			message.textContent = "操作未完成，请刷新本页检查状态。";
		} finally {
			busy = false;
			updateControls();
			// 失败时暂停自动查询，仍允许手动检查，过期后清掉设备码。
			if (pending) schedule(next <= Date.now());
		}
	}
	if (pending) {
		waitForDevice(pending);
		updateControls();
		schedule();
	}
	document.addEventListener("visibilitychange", () => schedule());
	document.addEventListener("click", event => {
		const button = event.target.closest("button");
		if (!button || button.disabled) return;
		const { kind, accountId } = button.dataset;
		if (kind === "logout" && !confirm("退出这个账号、清除其本机临时对话和照片，并尝试撤销授权？")) return;
		return act(kind, accountId);
	});
}

function page(host) {
	const nonce = random(18);
	const { activeId, accounts: allAccounts, unavailable, devicePending } = host.status();
	// 刷新页面仅恢复轮询时间，不序列化设备凭据或上一次的验证码。
	const pending = Number.isSafeInteger(devicePending?.expiresAt) && Number.isInteger(devicePending.interval) && devicePending.interval > 0
		? { interval: devicePending.interval, expiresAt: devicePending.expiresAt } : null;
	if (unavailable) return deny();
	const accounts = allAccounts.filter(a => a.kind === "codex");
	const active = accounts.find(a => a.id === activeId);
	const button = (kind, title, id = "") => `<button data-kind="${kind}"${id ? ' data-account-id="' + escape(id) + '"' : ""}>${title}</button>`;
	const rows = accounts.map(a => {
		const selected = a.id === activeId;
		const state = !a.signedIn ? "已退出" : a.enabled ? "已授权订阅" : "未授权订阅";
		return `<article><strong>${escape(a.label)}${selected ? " · 当前使用" : ""}</strong><p>${state}</p><div>${
			a.signedIn && !selected ? button("select", "使用此账号", a.id) : ""
		}${!a.signedIn || !a.enabled ? button("device-start", "重新登录", a.id) : ""}${
			a.signedIn ? button("logout", "退出", a.id) : ""
		}</div></article>`;
	}).join("");
	const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Siri 大模型 · 本机登录</title><style nonce="${nonce}">
:root{color-scheme:light dark;--paper:#f3f5f7;--card:#fff;--ink:#152b30;--dim:#4f6265;--accent:#076552;--tint:#d8f1e9}
@media(prefers-color-scheme:dark){:root{--paper:#101918;--card:#1e2b29;--ink:#eff5f2;--dim:#b2c4bf;--accent:#91e5cd;--tint:#213f39}}
body{margin:0 auto;padding:max(30px,env(safe-area-inset-top)) 20px 36px;max-width:31rem;font:16px/1.55 system-ui;color:var(--ink);background:var(--paper)}
header{font-size:14px;font-weight:600;color:var(--accent)}h1{font-size:29px;line-height:1.2;margin:10px 0 16px}
p{font-size:15px;color:var(--dim);margin:8px 0 14px}article{background:var(--card);border-radius:18px;margin:14px 0;padding:18px}
button{font:600 16px system-ui;color:var(--accent);background:var(--tint);border:0;border-radius:12px;min-height:46px;padding:10px 16px}
div{display:flex;flex-wrap:wrap;gap:10px}main>button{width:100%;margin-top:8px}button[data-kind=smoke],main>button:first-of-type{background:var(--ink);color:var(--card)}
#device-code{display:block;user-select:all;-webkit-user-select:all;font:700 25px ui-monospace,monospace;letter-spacing:2px;margin:10px 0}#device-link{color:var(--accent);font-weight:600}#device div{margin-top:14px}
button:disabled{opacity:.55}#message{font-weight:600;color:var(--accent);overflow-wrap:anywhere}small{display:block;margin-top:20px;font-size:13px;color:var(--dim)}
</style></head><body><header>Siri 大模型 · 本机设置</header><main><h1>ChatGPT 订阅</h1>
<p>使用 Codex 设备码授权 ChatGPT 订阅，可进行对话、识图、联网搜索、查询额度和原生绘图。授权保存在本机 Surge 脚本存储中，按需续期。</p>
${rows}
${active?.enabled ? button("smoke", "测试一次问答", active.id) : ""}
${button("device-start", accounts.length ? "Codex 设备码登录 · 添加账号" : "Codex 设备码登录")}
<article id="device" hidden><strong>等待 Codex 授权</strong><code id="device-code"></code>
<p>仅在 auth.openai.com 输入本人发起的设备码。请勿将设备码或截图发给他人。</p>
<a id="device-link" href="https://auth.openai.com/codex/device" target="_blank" rel="noopener noreferrer">打开 OpenAI 授权页 ↗</a>
<div>${button("device-poll", "检查授权")}${button("device-cancel", "取消登录")}</div></article>
<p id="message" role="status" aria-live="polite"></p>
<small>${active?.enabled ? "测试只发送「请只回复 OK」，会使用少量订阅额度。登录不会自动更改 Siri 的服务商。" : "需要符合条件的 ChatGPT 账号。请只在官方页面输入登录信息，并允许本应用使用订阅额度。"}</small>
<small>请保持局域网代理共享关闭，避免分享抓包记录或授权链接。此页无需 HTTPS 解密。</small>
</main><script nonce="${nonce}">(${browser.toString()})("${host.pageTicket()}",${JSON.stringify(pending || null)})</script></body></html>`;
	return response(200, body, {
		"Content-Type": "text/html; charset=utf-8",
		"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
	});
}

async function action(request, host) {
	const header = key => headerOf(request.headers, key);
	const site = header("Sec-Fetch-Site");
	if (request.method !== "POST" || header("Origin") !== ORIGIN || (site && site !== "same-origin") ||
		!/^application\/json(?:;|$)/i.test(header("Content-Type")) || !host.pageTicket(header("X-Siri-Local"))) return deny();
	if (typeof request.body !== "string" || request.body.length > 512) return deny();
	const data = JSON.parse(request.body);
	if (!data || Object.keys(data).some(key => key !== "kind" && key !== "accountId")) return deny();
	const { kind, accountId } = data;
	if (!["device-start", "device-poll", "device-cancel", "select", "logout", "smoke"].includes(kind)) return deny();
	if (["device-poll", "device-cancel"].includes(kind) && accountId !== undefined) return deny();
	if (["select", "logout", "smoke"].includes(kind) && !accountId) return deny();
	if (accountId !== undefined && (typeof accountId !== "string" || !/^[\w-]+$/.test(accountId))) return deny();
	if (kind === "smoke") {
		if (accountId !== host.status().activeId) return deny();
		const settings = readSettings();
		const selected = settings[phoneModelKey(accountId)] || "auto";
		const effort = settings[phoneEffortKey(accountId, selected)] || "auto";
		try {
			const { model, text, servedModel } = await host.ask({ model: selected, effort, timeout: 38, messages: [{ role: "user", parts: [{ type: "text", text: "请只回复 OK" }] }] });
			return json(200, { ok: true, passed: text.trim() === "OK", model, ...(servedModel && { servedModel }) });
		} catch (error) {
			return json(200, { ok: false, error: error.message });
		}
	}
	return json(200, await host.action({ kind, accountId }));
}

export async function local(request, host) {
	try {
		const { url, method } = request;
		const authority = headerOf(request.headers, "Host");
		if (authority && authority !== "127.0.0.1:6152") return deny();
		if (url === PANEL + "action") return await action(request, host);
		return method === "GET" && url === PANEL ? page(host) : deny();
	} catch {
		return deny();
	}
}
