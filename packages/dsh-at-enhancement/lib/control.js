const PREFIX = '/_dsh/at-enhancement';
/** 对外暴露的最大候选数（与 listExternal 默认值一致）。 */
const MAX_RESULTS = 20;
function json(res, status, value) {
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(value));
}
async function readJson(req, limit = 16 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > limit)
            throw new Error('request body too large');
        chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text)
        return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw new Error('expected a JSON object');
    return parsed;
}
function statusPayload(store, mount) {
    return {
        enabled: store.config.enabled,
        provider: mount.status().provider,
        maxResults: MAX_RESULTS,
        statePath: store.statePath,
    };
}
/**
 * 注册控制 API。
 * @param ctx - 宿主上下文（需要 webServer）。
 * @param store - 配置存储。
 * @param mount - 外部引用挂载结果（读取 provider 状态）。
 * @returns 释放函数，注销全部路由。
 */
export function registerControl(ctx, store, mount) {
    const disposers = [];
    const wrap = (handler) => (req, res) => {
        handler(req, res).catch((error) => {
            ctx.logger?.error?.('[dsh-at-enhancement] control API error', error);
            if (!res.headersSent)
                json(res, 500, { error: 'internal error' });
            else
                res.end();
        });
    };
    const add = (path, handler) => {
        disposers.push(ctx.webServer.register({ kind: 'exact', path, handler: wrap(handler), auth: 'required' }));
    };
    add(`${PREFIX}/status`, async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD')
            return json(res, 405, { error: 'method not allowed' });
        json(res, 200, statusPayload(store, mount));
    });
    add(`${PREFIX}/config`, async (req, res) => {
        if (req.method !== 'POST')
            return json(res, 405, { error: 'method not allowed' });
        const body = await readJson(req);
        const patch = {};
        if (typeof body.enabled === 'boolean')
            patch.enabled = body.enabled;
        if (Object.keys(patch).length === 0)
            return json(res, 400, { error: 'no recognized fields' });
        store.updateConfig(patch);
        json(res, 200, statusPayload(store, mount));
    });
    return () => {
        for (const dispose of disposers.splice(0)) {
            try {
                dispose();
            }
            catch {
                /* 注销失败不影响退出 */
            }
        }
    };
}
