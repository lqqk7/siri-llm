import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 仅交给官方 CLI 处理登录和凭据。不要把上层进程的 API Key、网关、MCP 或调试变量带进来。
export function cliEnvironment(env = process.env) {
	const allowed = ["HOME", "USER", "PATH", "LANG", "LC_ALL", "TMPDIR", "TZ", "CODEX_HOME", "SystemRoot"];
	return Object.fromEntries(allowed.filter(k => env[k]).map(k => [k, env[k]]));
}

function binary() {
	const bundled = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
	if (process.platform === "darwin" && existsSync(bundled)) return bundled;
	return "codex";
}

function failure(code = "UNAVAILABLE") {
	return Object.assign(new Error(code), { code });
}

// 输入永远走 stdin。只有用户在自己的终端主动登录时，才把浏览器授权流程交给交互式 CLI。
function run(args, { cwd, input = "", signal, interactive = false } = {}) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(failure("TIMEOUT"));
		const child = spawn(binary(), args, {
			cwd, env: cliEnvironment(), shell: false, stdio: interactive ? "inherit" : "pipe",
		});
		let out = "", err = "", stopped = false;
		const stop = () => {
			stopped = true;
			child.kill("SIGKILL");
		};
		signal?.addEventListener("abort", stop, { once: true });
		child.once("error", () => reject(failure()));
		child.once("close", code => {
			signal?.removeEventListener("abort", stop);
			if (stopped) return reject(failure(signal?.aborted ? "TIMEOUT" : "UNAVAILABLE"));
			resolve({ code, out, err });
		});
		if (!interactive) {
			child.stdout.setEncoding("utf8").on("data", chunk => {
				out += chunk;
				if (out.length > 1024 * 1024) stop();
			});
			child.stderr.setEncoding("utf8").on("data", chunk => {
				if (err.length < 16384) err += chunk;
			});
			// 如果 CLI 在读取提示之前就因版本、权限等原因退出，交给 close 统一处理。
			child.stdin.on("error", () => {});
			child.stdin.end(input);
		}
	});
}

export function loginType({ code, out, err }) {
	const text = (out + "\n" + err).replace(/\x1b\[[0-9;]*m/g, "");
	if (code === 0 && /^Logged in using ChatGPT\s*$/im.test(text)) return "chatgpt";
	if (/not logged in/i.test(text)) return "none";
	return "other";
}

export async function account(signal) {
	return loginType(await run(["login", "status"], { signal }));
}

export async function login() {
	const current = await account(AbortSignal.timeout(10000));
	if (current === "chatgpt") return;
	// 已登录的其他账号不应被这个命令静默替换。
	if (current !== "none") throw failure("SIGN_IN_REQUIRED");
	const { code } = await run(["login"], { interactive: true });
	if (code !== 0 || (await account(AbortSignal.timeout(10000))) !== "chatgpt") throw failure("SIGN_IN_REQUIRED");
}

const settings = [
	'forced_login_method="chatgpt"',
	'model_provider="openai"',
	'approval_policy="never"',
	'default_permissions="siri"',
	'permissions.siri.filesystem={":minimal"="read",":workspace_roots"="read"}',
	"permissions.siri.network.enabled=false",
	"features={shell_tool=false,unified_exec=false,apps=false,plugins=false,hooks=false,memories=false,multi_agent=false,view_image=false,image_generation=false,computer_use=false,browser_use=false}",
	'web_search="disabled"',
	"project_doc_max_bytes=0",
	'history.persistence="none"',
	'model_reasoning_effort="low"',
	'developer_instructions="You are answering a Siri request. Return only the final answer in the language requested. Interpret the JSON array as ordered chat messages, following its system message for formatting. Do not use tools or access the computer."',
];

export function execArgs() {
	return ["exec", "--json", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", ...settings.flatMap(s => ["-c", s]), "-"];
}

// 只接受完整成功回合的最终答复。原始 stderr 和事件可能包含用户输入、账号或本机路径。
export function readAnswer({ code, out, err }) {
	let answer, completed = false, failed = false;
	const messages = [err];
	for (const line of out.split("\n")) {
		if (!line.trim()) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			throw failure();
		}
		// 若 CLI 升级后意外发出工具事件，不把对应回合的结果交给用户。
		if (event.type?.startsWith("item.") && !["agent_message", "reasoning", "plan_update"].includes(event.item?.type)) throw failure();
		if (event.type === "item.completed" && event.item?.type === "agent_message") answer = event.item.text;
		if (event.type === "turn.completed") completed = true;
		if (event.type === "turn.failed") failed = true;
		if (event.type === "error" || event.type === "turn.failed") messages.push(event.message, event.error?.message);
	}
	if (code === 0 && completed && !failed && typeof answer === "string" && answer.trim()) return answer.trim();
	const reason = messages.join("\n");
	if (/usage limit|quota|rate limit|429\b/i.test(reason)) throw failure("QUOTA");
	if (/not logged in|sign in|unauthorized|401\b|token (has )?expired/i.test(reason)) throw failure("SIGN_IN_REQUIRED");
	throw failure();
}

export async function askCodex(messages, { signal }) {
	if ((await account(signal)) !== "chatgpt") throw failure("SIGN_IN_REQUIRED");
	const cwd = await mkdtemp(join(tmpdir(), "siri-llm-"));
	try {
		const response = await run(execArgs(), { cwd, signal, input: JSON.stringify(messages) });
		return readAnswer(response);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
