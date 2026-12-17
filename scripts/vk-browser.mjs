import { fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { saveVK, vkManagementUrl } from '../vk.js';

const setupLifetimeSeconds = 600;
const maxFormBytes = 4096;

const setupForm = `
    <p>在妙言小智登录并复制 VK，然后粘贴到这里。</p>
    <p><a href="${vkManagementUrl}" target="_blank" rel="noreferrer">打开妙言小智获取 VK</a></p>
    <form method="post" autocomplete="off">
        <label for="vk">VK 密钥</label>
        <input id="vk" name="vk" type="password" required maxlength="512" autocomplete="off" spellcheck="false">
        <button type="submit">保存 VK</button>
    </form>
    <p class="hint">VK 会保存在这台电脑上。保存后回到 Agent 继续。</p>`;

function renderPage(res, status, content) {
    res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        'Referrer-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff'
    });
    res.end(`<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>配置妙言小智 VK</title>
<style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 40px 18px; background: #f3f6fb; color: #172033; font: 16px/1.6 system-ui, sans-serif; }
    main { max-width: 440px; margin: auto; padding: 28px; border: 1px solid #dce3ef; border-radius: 16px; background: white; }
    h1 { margin: 0 0 12px; font-size: 25px; line-height: 1.3; }
    a { color: #075fc4; font-weight: 600; }
    label { display: block; font-weight: 600; }
    input { display: block; width: 100%; margin: 6px 0 14px; padding: 10px; border: 1px solid #8b99af; border-radius: 8px; font: inherit; }
    button { padding: 9px 17px; border: 0; border-radius: 8px; background: #075fc4; color: white; font: inherit; font-weight: 650; cursor: pointer; }
    .hint { margin-bottom: 0; color: #505f75; font-size: 14px; }
    [role="alert"] { color: #a62626; }
</style>
<main><h1>配置妙言小智 VK</h1>${content}</main>
</html>`);
}

async function readForm(req) {
    if (Number(req.headers['content-length']) > maxFormBytes) return null;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > maxFormBytes) return null;
        chunks.push(chunk);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function createSetupServer() {
    const pathname = `/setup/${randomBytes(24).toString('base64url')}`;
    let saving = false;
    let origin;

    const server = createServer(async (req, res) => {
        if (req.headers.host !== origin.host || req.url !== pathname) {
            res.writeHead(404).end();
            return;
        }

        if (req.method === 'GET') {
            renderPage(res, 200, setupForm);
            return;
        }

        const contentType = req.headers['content-type']?.split(';')[0];
        if (req.method !== 'POST' || req.headers.origin !== origin.origin || contentType !== 'application/x-www-form-urlencoded') {
            res.writeHead(403).end();
            return;
        }

        if (saving) {
            renderPage(res, 409, '<p role="alert">正在保存 VK，请回到 Agent 检查配置状态。</p>');
            return;
        }

        saving = true;
        try {
            const form = await readForm(req);
            const vk = form?.get('vk')?.trim();
            if (!vk || vk.length > 512 || /[\x00-\x1f\x7f]/.test(vk)) {
                saving = false;
                renderPage(res, 400, `<p role="alert">请重新复制并粘贴完整的 VK。</p>${setupForm}`);
                return;
            }

            await saveVK(vk);
        } catch {
            saving = false;
            renderPage(res, 500, `<p role="alert">保存失败，请确认 Agent 的运行账户可以写入本机配置目录。</p>${setupForm}`);
            return;
        }

        res.once('finish', () => server.close());
        renderPage(res, 200, '<p><strong>VK 已保存。</strong></p><p>请回到 Agent，说「已保存，继续」。</p>');
    });

    server.requestTimeout = 5000;
    server.headersTimeout = 5000;
    server.once('error', () => process.exit(1));
    server.listen(0, '127.0.0.1', () => {
        origin = new URL(`http://127.0.0.1:${server.address().port}`);
        const expiry = setTimeout(() => {
            server.close();
            server.closeAllConnections();
        }, setupLifetimeSeconds * 1000);
        server.once('close', () => clearTimeout(expiry));
        process.send(new URL(pathname, origin).href, () => process.disconnect());
    });
}

export function openInBrowser(url) {
    const commands = {
        darwin: ['open', url],
        linux: ['xdg-open', url],
        win32: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:MYXZ_BROWSER_URL']
    };
    const command = commands[process.platform];
    if (!command) return;

    const [program, ...args] = command;
    const opener = spawn(program, args, {
        detached: true, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, MYXZ_BROWSER_URL: url }
    });
    opener.once('error', () => {});
    opener.unref();
}

export async function startBrowserVKSetup() {
    const child = fork(fileURLToPath(import.meta.url), ['--serve-vk-page'], {
        detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true
    });

    const setupUrl = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            child.kill();
            reject(new Error('VK setup page did not start'));
        }, 5000);
        const startupFailed = () => {
            clearTimeout(timeout);
            reject(new Error('VK setup page could not start'));
        };
        child.once('error', startupFailed);
        child.once('exit', startupFailed);
        child.once('message', (address) => {
            clearTimeout(timeout);
            resolve(address);
        });
    });
    child.unref();
    openInBrowser(setupUrl);

    return { success: true, status: 'setup_pending', setupUrl, vkSignupUrl: vkManagementUrl, expiresInSeconds: setupLifetimeSeconds };
}

if (process.argv[2] === '--serve-vk-page' && process.send) createSetupServer();
