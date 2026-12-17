import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cliEnvironment, execArgs, loginType, readAnswer } from "../bridge/codex.mjs";
import { pairingKey } from "../bridge/pairing.mjs";
import { validPairingKey } from "../src/codex.mjs";

async function fixture(t) {
	const directory = await mkdtemp(join(tmpdir(), "siri-bridge-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

test("订阅登录仅认官方 ChatGPT 状态，拒绝 API Key、无登录及未知文案", () => {
	const status = (err, code = 0) => loginType({ out: "", err, code });
	assert.equal(status("Logged in using ChatGPT\n"), "chatgpt");
	assert.equal(status("Not logged in", 1), "none");
	assert.equal(status("Logged in using an API key"), "other");
	assert.equal(status("Logged in using ChatGPT", 1), "other");
	assert.equal(status("unexpected ChatGPT"), "other");
	assert.equal(status(""), "other");
});

test("CLI 不继承其他账户的密钥、端点、加载器或终端代理参数，不允许静默回退", () => {
	const env = cliEnvironment({
		HOME: "/test", PATH: "/bin", CODEX_HOME: "/isolated", OPENAI_BASE_URL: "private", CODEX_API_KEY: "private",
		OPENAI_API_KEY: "private", NODE_OPTIONS: "private", CODEX_THREAD_ID: "private", HTTPS_PROXY: "private",
	});
	assert.deepEqual(env, { HOME: "/test", PATH: "/bin", CODEX_HOME: "/isolated" });
	const args = execArgs();
	assert.equal(args.at(-1), "-");
	for (const flag of ["--json", "--ephemeral", "--ignore-user-config", 'forced_login_method="chatgpt"', 'model_provider="openai"', 'approval_policy="never"', 'default_permissions="siri"', "permissions.siri.network.enabled=false"]) {
		assert.ok(args.includes(flag), flag);
	}
	for (const tool of ["shell_tool", "unified_exec", "plugins", "hooks", "memories", "apps", "multi_agent", "view_image", "image_generation"]) {
		assert.ok(args.some(s => s.includes(tool + "=false")), tool);
	}
});

test("只返回完成回合的最终文本，拒绝中途退出、非 JSON、空回答和失败回合", () => {
	const agent = text => ({ type: "item.completed", item: { type: "agent_message", text } });
	const turn = { type: "turn.completed" };
	const result = (...events) => ({ code: 0, out: events.map(e => JSON.stringify(e)).join("\n"), err: "" });
	assert.equal(readAnswer(result(agent("说明"), agent("  答复 \n"), turn)), "答复");
	for (const response of [
		result(agent("半句")), result(turn), result(agent("  "), turn),
		...["command_execution", "mcp_tool_call", "file_change"].map(type => result({ type: "item.started", item: { type } }, agent("意外结果"), turn)),
		result(agent("半句"), { type: "turn.failed" }, turn),
		{ ...result(agent("部分结果"), turn), code: 1 },
		{ code: 0, out: "Bad JSON: private", err: "" },
	]) assert.throws(() => readAnswer(response), { code: "UNAVAILABLE", message: "UNAVAILABLE" });
});

test("CLI 错误仅返回稳定错误码，不携带标准错误、私有路径和提示词", () => {
	for (const [raw, code] of [["usage limit", "QUOTA"], ["429", "QUOTA"], ["not logged in", "SIGN_IN_REQUIRED"], ["unclassified", "UNAVAILABLE"]]) {
		const out = JSON.stringify({ type: "turn.failed", error: { message: "private " + raw } });
		assert.throws(() => readAnswer({ code: 1, out, err: "private" }), { message: code, code });
	}
});

test("配对密钥仅当前用户可读，重用、轮换和拒绝不安全的文件权限", async t => {
	const directory = join(await fixture(t), "keys");
	const first = await pairingKey({ directory });
	assert.ok(validPairingKey(first));
	assert.equal(first, await pairingKey({ directory }));
	assert.notEqual(first, await pairingKey({ directory, rotate: true }));
	assert.equal((await lstat(directory)).mode & 0o777, 0o700);
	const file = join(directory, "pairing.key");
	assert.equal((await lstat(file)).mode & 0o777, 0o600);
	await chmod(file, 0o644);
	await assert.rejects(pairingKey({ directory }), /权限/);
	await chmod(directory, 0o755);
	await assert.rejects(pairingKey({ directory }), /目录/);
});

test("配对命令拒绝符号链接和输出重定向，防止密钥进入自动化日志", async t => {
	const directory = await fixture(t);
	await symlink("elsewhere", join(directory, "pairing.key"));
	await assert.rejects(pairingKey({ directory }), /权限/);
	const script = fileURLToPath(new URL("../bridge/cli.mjs", import.meta.url));
	const child = spawnSync(process.execPath, [script, "pair"], { env: { HOME: directory }, encoding: "utf8" });
	assert.equal(child.status, 1);
	assert.equal(child.stdout, "");
	assert.match(child.stderr, /交互终端/);
});
