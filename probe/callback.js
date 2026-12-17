// 无凭据预检。只接受模块中列出的固定地址，页面不加载任何外部资源。
(() => {
	const callback = /^http:\/\/127\.0\.0\.1:(1455|6152)\/auth\/callback\?probe=siri-llm$/.exec($request.url);
	const page = /^http:\/\/(siri-llm\.invalid|example\.com)\/siri-llm-check$/.test($request.url);
	if ((!page && !callback) || $request.method !== "GET") return $done({});
	const port = callback?.[1];
	const title = port ? "回调已到达 Surge · " + port : "测试页已到达 Surge";
	const ready = typeof globalThis.crypto?.getRandomValues === "function";
	const body = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title +
		'</title><body style="font:18px/1.6 system-ui;padding:1rem;color:#133e35;background:#f4faf8"><h2>' + title +
		'</h2><p>安全随机数' + (ready ? "可用" : "不可用") + '。本页未登录、未读取或保存账号。</p>' +
		(port ? '<p>请只反馈标题及随机数是否可用。</p>' : '<p>依次打开两条链接，返回这里再测另一条。只有显示“回调已到达 Surge”才算通过。</p>') +
		'<p><a href="http://127.0.0.1:1455/auth/callback?probe=siri-llm">测试回调 1455</a></p><p><a href="http://127.0.0.1:6152/auth/callback?probe=siri-llm">测试回调 6152</a></p></body></html>';
	$done({ response: { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }, body } });
})();
