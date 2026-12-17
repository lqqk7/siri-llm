import { validPairingKey } from "../src/codex.mjs";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

function generate() {
	let key;
	do key = randomBytes(32).toString("base64url");
	while (!validPairingKey(key));
	return key;
}

// 配对密钥只用于客户端访问本机服务，独立于 ChatGPT 登录，不能从模块参数或 Git 中取得。
export async function pairingKey({ directory = join(homedir(), ".siri-llm"), rotate = false } = {}) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const stat = await lstat(directory);
	const privateToUser = s => s.uid === process.getuid() && (s.mode & 0o077) === 0;
	if (!stat.isDirectory() || !privateToUser(stat)) throw new Error("请确认 ~/.siri-llm 是仅当前用户可访问的目录（700）。");
	const path = join(directory, "pairing.key");
	if (rotate) {
		const temp = path + "." + randomBytes(12).toString("hex");
		await writeFile(temp, generate(), { mode: 0o600, flag: "wx" });
		try {
			await rename(temp, path);
		} finally {
			await unlink(temp).catch(() => {});
		}
	} else {
		try {
			await writeFile(path, generate(), { mode: 0o600, flag: "wx" });
		} catch (err) {
			if (err.code !== "EEXIST") throw err;
		}
	}
	const file = await lstat(path);
	if (!file.isFile() || !privateToUser(file) || file.nlink !== 1 || file.size !== 43) throw new Error("请检查配对密钥的类型和权限（600）。");
	const key = await readFile(path, "utf8");
	if (!validPairingKey(key)) throw new Error("配对密钥无效。");
	return key;
}
