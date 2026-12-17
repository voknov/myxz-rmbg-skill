import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import axios from 'axios';

const scratch = await mkdtemp(path.join(tmpdir(), 'myxz-rmbg-test-'));
const configDir = path.join(scratch, 'config');
const saveDir = path.join(scratch, 'output');
const input = path.join(scratch, 'product.png');
await writeFile(input, 'fixture-image-bytes');
process.env.VOKWA_SKILL_DATA_DIR = configDir;
delete process.env.RMBG_VK;

const { default: run } = await import('../index.js');
const { utils } = await import('../utils.js');
const { resolveVK, saveVK, vkConfigPath } = await import('../vk.js');
const { cancelVKAuthorization, completeVKAuthorization, ensureRmbgVK } = await import('../scripts/vk-authorization.mjs');

const cli = fileURLToPath(new URL('../scripts/myxz.mjs', import.meta.url));
const sessionPath = path.join(configDir, 'rmbg-authorization-session.json');
const authorizationId = 'A'.repeat(43);
const approvalUrl = 'https://www.pictech.cc/picts/skill-authorize#authorizationId=' + authorizationId;
const fixtureVK = 'rmbg-test-vk';
const png = Buffer.from('fixture-output-bytes');
const realFetch = globalThis.fetch;
const realAdapter = axios.defaults.adapter;
const request = { input, saveDir, backgroundColor: '#ffffff', clientType: 'workbuddy' };

let actions;
let imageCalls;
let status;
let authorizeUrl;
let challenge;
let lostExchange;

beforeEach(async () => {
    await rm(configDir, { force: true, recursive: true });
    await rm(saveDir, { force: true, recursive: true });
    delete process.env.RMBG_VK;
    actions = [];
    imageCalls = [];
    status = 'PENDING';
    authorizeUrl = approvalUrl;
    lostExchange = false;

    globalThis.fetch = async (url, options) => {
        assert.equal(url.origin, 'https://stableai.com.cn');
        const action = url.pathname.split('/').at(-1);
        const body = JSON.parse(options.body);
        actions.push({ action, body });
        if (action === 'start') {
            assert.equal(body.skillId, 'myxz-rmbg-skill');
            assert.equal(body.codeChallengeMethod, 'S256');
            challenge = body.codeChallenge;
            return Response.json({
                code: 200,
                data: { authorizationId, authorizeUrl, verificationCode: 'ABCD-EFGH', expiresIn: 600, pollInterval: 5 }
            });
        }
        assert.equal(body.authorizationId, authorizationId);
        assert.equal(createHash('sha256').update(body.codeVerifier, 'ascii').digest('base64url'), challenge);
        if (action === 'exchange') {
            if (lostExchange) {
                lostExchange = false;
                return new Response(null, { status: 503 });
            }
            return Response.json({ code: 200, data: { vk: fixtureVK } });
        }
        return Response.json({ code: 200, data: { status: action === 'cancel' ? 'CANCELLED' : status, pollInterval: 5 } });
    };

    utils.sleep = async () => {};
    axios.defaults.adapter = async config => {
        imageCalls.push(config.url);
        if (config.url.endsWith('/submittask')) {
            assert.equal(config.headers.get('X-Skill-VK'), fixtureVK);
            assert.match(config.data.getBuffer().toString(), /name="backgroundColor"\r\n\r\n#ffffff/);
            return { data: { code: 200, data: { taskId: 'test-order###1' } }, status: 200, config };
        }
        if (config.url.endsWith('/querytask')) {
            assert.equal(config.headers.get('X-Skill-VK'), fixtureVK);
            return {
                data: { code: 200, data: { status: 200, resultUrl: 'https://example.com/result.png' } },
                status: 200,
                config
            };
        }
        assert.equal(config.url, 'https://example.com/result.png');
        return { data: png, status: 200, config };
    };
});

after(async () => {
    globalThis.fetch = realFetch;
    axios.defaults.adapter = realAdapter;
    await rm(scratch, { force: true, recursive: true });
});

test('native first use authorizes and then resumes the same RMBG job', async () => {
    const initial = await run(request);
    assert.equal(initial.status, 'authorization_required');
    assert.equal(initial.authorization.authorizeUrl, approvalUrl);
    assert.equal(initial.authorization.verificationCode, 'ABCD-EFGH');
    assert.equal(actions[0].body.clientType, 'workbuddy');
    assert.deepEqual(imageCalls, []);
    await assert.rejects(stat(saveDir), { code: 'ENOENT' });

    assert.equal((await run(request)).status, 'authorization_required');
    assert.equal((await run(request)).status, 'authorization_required');
    assert.deepEqual(actions.map(item => item.action), ['start', 'poll']);
    assert.deepEqual(imageCalls, []);

    status = 'APPROVED';
    const pending = JSON.parse(await readFile(sessionPath, 'utf8'));
    await writeFile(sessionPath, JSON.stringify({ ...pending, nextPollAt: 0 }));

    const finished = await run(request);
    assert.equal(finished.success, true);
    assert.equal(finished.data.backgroundColor, '#ffffff');
    assert.equal(finished.data.successCount, 1);
    assert.deepEqual(await readFile(finished.data.results[0].localPath), png);
    assert.deepEqual(actions.map(item => item.action), ['start', 'poll', 'poll', 'exchange']);
    assert.equal(imageCalls.length, 3);
    assert.equal((await readFile(vkConfigPath, 'utf8')).trim(), fixtureVK);
    if (process.platform !== 'win32') assert.equal((await stat(vkConfigPath)).mode & 0o777, 0o600);
    await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
    assert(!JSON.stringify(finished).includes(fixtureVK));

    const repeat = await run(request);
    assert.equal(repeat.data.results[0].cached, true);
    assert.equal(actions.length, 4);
    assert.equal(imageCalls.length, 3);
});

test('existing VK takes precedence and CLI status never includes the key', async () => {
    await saveVK('local-fixture');
    process.env.RMBG_VK = 'environment-fixture';
    assert.equal((await resolveVK({ config: { vk: 'config-fixture' }, vk: 'input-fixture' })).vk, 'config-fixture');
    assert.equal((await resolveVK({ vk: 'input-fixture' })).vk, 'input-fixture');
    const cliStatus = execFileSync(process.execPath, [cli, 'check-vk'], { encoding: 'utf8' });
    assert.equal(JSON.parse(cliStatus).source, 'environment');
    assert(!cliStatus.includes('environment-fixture'));
    delete process.env.RMBG_VK;
    assert.equal((await resolveVK()).vk, 'local-fixture');
    assert.deepEqual(actions, []);
});

test('missing image input does not start authorization', async () => {
    const result = await run({ input: [] });
    assert.equal(result.success, false);
    assert.match(result.message, /缺少输入图片/);
    assert.deepEqual(actions, []);
});

test('an interrupted exchange resumes using the same request ID', async () => {
    await ensureRmbgVK();
    status = 'APPROVED';
    lostExchange = true;
    assert.equal((await completeVKAuthorization()).status, 'authorization_unavailable');
    const complete = await completeVKAuthorization();
    assert.equal(complete.status, 'configured');
    assert(!Object.hasOwn(complete, 'vk'));
    const exchanges = actions.filter(item => item.action === 'exchange');
    assert.equal(exchanges.length, 2);
    assert.equal(exchanges[0].body.exchangeRequestId, exchanges[1].body.exchangeRequestId);
});

test('a denied or cancelled authorization never starts an image job', async () => {
    await ensureRmbgVK();
    status = 'DENIED';
    assert.equal((await run(request)).status, 'authorization_denied');
    await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
    await ensureRmbgVK();
    assert.equal((await cancelVKAuthorization()).status, 'authorization_cancelled');
    assert.equal(actions.at(-1).action, 'cancel');
    await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
    assert.deepEqual(imageCalls, []);
});

test('an authorization response must point to the official confirmation page', async () => {
    authorizeUrl = approvalUrl.replace('/picts/skill-authorize', '/unrelated');
    const result = await ensureRmbgVK();
    assert.equal(result.status, 'authorization_unavailable');
    await assert.rejects(stat(sessionPath), { code: 'ENOENT' });
});

test('CLI issues the official RMBG authorization link without image work', async () => {
    const mockStart = path.join(scratch, 'mock-start.mjs');
    await writeFile(mockStart, `globalThis.fetch = async (url, options) => {
        const request = JSON.parse(options.body);
        if (!url.pathname.endsWith('/start') || request.skillId !== 'myxz-rmbg-skill' || request.clientType !== 'workbuddy') {
            throw new Error('Unexpected authorization request');
        }
        return Response.json({code: 200, data: {
            authorizationId: ${JSON.stringify(authorizationId)},
            authorizeUrl: ${JSON.stringify(approvalUrl)}, verificationCode: 'ABCD-EFGH', expiresIn: 600
        }});
    };`);
    const result = spawnSync(process.execPath, [
        '--import', mockStart, cli, 'rmbg', '--input', input,
        '--background-color', '#ffffff', '--save-dir', saveDir, '--client', 'workbuddy'
    ], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.status, 'authorization_required');
    assert.equal(output.authorization.authorizeUrl, approvalUrl);
    assert(!result.stdout.includes('codeVerifier'));
    await assert.rejects(stat(saveDir), { code: 'ENOENT' });
});

test('the local fallback page can save a VK without printing it', async t => {
    await mkdir(configDir, { recursive: true });
    const child = fork(fileURLToPath(new URL('../scripts/vk-browser.mjs', import.meta.url)), ['--serve-vk-page'], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    t.after(() => child.kill());
    const setupUrl = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('VK setup page did not start')), 5000);
        child.once('message', url => { clearTimeout(timer); resolve(url); });
        child.once('exit', code => { clearTimeout(timer); reject(new Error('VK setup page exited with ' + code)); });
    });
    const origin = new URL(setupUrl).origin;
    const page = await realFetch(setupUrl, { signal: AbortSignal.timeout(5000) });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /保存 VK/);
    const response = await realFetch(setupUrl, {
        method: 'POST',
        headers: { Origin: origin },
        body: new URLSearchParams({ vk: fixtureVK }),
        signal: AbortSignal.timeout(5000)
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /VK 已保存/);
    assert(!text.includes(fixtureVK));
    assert.equal((await resolveVK()).vk, fixtureVK);
});
