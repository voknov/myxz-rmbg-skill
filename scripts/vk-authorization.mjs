import { createHash, randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { resolveVK, saveVK, vkConfigPath, writePrivateFile } from '../vk.js';
import { openInBrowser } from './vk-browser.mjs';

const deviceApi = 'https://stableai.com.cn/myxz/skill/auth/';
const sessionPath = path.join(path.dirname(vkConfigPath), 'rmbg-authorization-session.json');
const idPattern = /^[A-Za-z0-9_-]{43}$/;
const clientTypePattern = /^[A-Za-z0-9_-]{1,40}$/;
const pendingResult = { success: false, status: 'authorization_pending', message: '请在官网确认授权后再继续。' };
let rmbgAuthorization;

function isOfficialAuthorizationUrl(value, authorizationId) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && ['www.pictech.cc', 'pictech.cc'].includes(url.hostname)
            && url.pathname === '/picts/skill-authorize'
            && !url.port && !url.username && !url.password && !url.search
            && url.hash === `#authorizationId=${authorizationId}`;
    } catch {
        return false;
    }
}

async function requestDeviceApi(action, body) {
    const response = await fetch(new URL(action, deviceApi), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) throw new Error('Skill authorization endpoint unavailable');
    const result = await response.json();
    if (result.code !== 200) throw new Error('Skill authorization request failed');
    return result.data ?? {};
}

async function readPendingSession() {
    let session;
    try {
        session = JSON.parse(await readFile(sessionPath, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
    }
    if (session && idPattern.test(session.authorizationId) && idPattern.test(session.codeVerifier)
        && /^[A-Za-z0-9_-]{32}$/.test(session.exchangeRequestId)
        && isOfficialAuthorizationUrl(session.authorizeUrl, session.authorizationId)
        && /^[A-Z0-9-]{4,16}$/i.test(session.verificationCode)
        && Number.isFinite(session.expiresAt) && session.expiresAt > Date.now()) {
        return session;
    }
    return null;
}

function pollInterval(value) {
    return Number.isFinite(value) ? Math.min(60, Math.max(5, value)) : 5;
}

async function createPendingSession(clientType) {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const response = await requestDeviceApi('start', {
        skillId: 'myxz-rmbg-skill', clientType, codeChallenge, codeChallengeMethod: 'S256'
    });
    const { authorizationId, authorizeUrl, verificationCode, expiresIn } = response;
    if (!idPattern.test(authorizationId) || !isOfficialAuthorizationUrl(authorizeUrl, authorizationId)
        || !/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(verificationCode)
        || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 600) {
        throw new Error('Invalid Skill authorization session');
    }

    const session = {
        authorizationId, authorizeUrl, verificationCode, codeVerifier,
        exchangeRequestId: randomBytes(24).toString('base64url'),
        pollInterval: pollInterval(response.pollInterval),
        expiresAt: Date.now() + expiresIn * 1000
    };
    await writePrivateFile(sessionPath, JSON.stringify(session));
    return session;
}

function authorizationRequired(session) {
    return {
        status: 'authorization_required',
        message: '请在妙言小智官网核对代码并确认授权，回来后即可继续原任务。',
        authorization: {
            authorizeUrl: session.authorizeUrl,
            verificationCode: session.verificationCode,
            expiresAt: session.expiresAt,
            pollInterval: pollInterval(session.pollInterval)
        }
    };
}

export async function startVKAuthorization(clientType = 'agent') {
    if (!clientTypePattern.test(clientType)) {
        return { success: false, status: 'invalid_params', message: '授权请求的平台标识无效。' };
    }
    try {
        const session = await readPendingSession() ?? await createPendingSession(clientType);
        openInBrowser(session.authorizeUrl);
        return {
            success: true,
            status: 'authorization_pending',
            authorizationUrl: session.authorizeUrl,
            confirmationCode: session.verificationCode,
            expiresInSeconds: Math.ceil((session.expiresAt - Date.now()) / 1000)
        };
    } catch {
        return { success: false, status: 'authorization_unavailable', message: '目前无法启动妙言小智官网授权。' };
    }
}

async function resumeVKAuthorization(session) {
    const proof = { authorizationId: session.authorizationId, codeVerifier: session.codeVerifier };
    if (!session.exchangeStarted) {
        if (session.nextPollAt > Date.now()) return pendingResult;

        session.nextPollAt = Date.now() + pollInterval(session.pollInterval) * 1000;
        await writePrivateFile(sessionPath, JSON.stringify(session));
        const { status, pollInterval: nextInterval } = await requestDeviceApi('poll', proof);
        if (status === 'PENDING') {
            session.pollInterval = pollInterval(nextInterval ?? session.pollInterval);
            session.nextPollAt = Date.now() + session.pollInterval * 1000;
            await writePrivateFile(sessionPath, JSON.stringify(session));
            return pendingResult;
        }
        if (['EXPIRED', 'DENIED', 'CANCELLED'].includes(status)) {
            await rm(sessionPath, { force: true }).catch(() => {});
            return { success: false, status: `authorization_${status.toLowerCase()}`, message: '本次授权已结束，请重新发起。' };
        }
        if (status !== 'APPROVED' && status !== 'CONSUMED') throw new Error('Invalid authorization status');

        session.exchangeStarted = true;
        await writePrivateFile(sessionPath, JSON.stringify(session));
    }

    const { vk } = await requestDeviceApi('exchange', { ...proof, exchangeRequestId: session.exchangeRequestId });
    if (typeof vk !== 'string' || !vk.trim()) throw new Error('Invalid authorization credential');
    try {
        await saveVK(vk.trim());
    } catch {
        return { success: false, status: 'vk_config_unwritable', message: '已取得授权，暂时无法写入本机 VK 配置，请检查目录权限后重试。' };
    }
    await rm(sessionPath, { force: true }).catch(() => {});
    return { success: true, status: 'configured', message: '妙言小智授权已完成。', vk: vk.trim() };
}

export async function completeVKAuthorization() {
    try {
        const session = await readPendingSession();
        if (!session) {
            return { success: false, status: 'authorization_expired', message: '请重新打开官网授权页。' };
        }
        const { success, status, message } = await resumeVKAuthorization(session);
        return { success, status, message };
    } catch {
        return { success: false, status: 'authorization_unavailable', message: '暂时无法确认官网授权状态。请稍后重试，或使用本机配置页。' };
    }
}

async function authorizeRmbg(clientType) {
    try {
        const session = await readPendingSession();
        if (!session) {
            return authorizationRequired(await createPendingSession(clientType));
        }

        const result = await resumeVKAuthorization(session);
        return result.status === 'authorization_pending' ? authorizationRequired(session) : result;
    } catch {
        return { status: 'authorization_unavailable', message: '暂时无法完成官网授权，请稍后重试或使用手动 VK 配置。' };
    }
}

export async function ensureRmbgVK(params = {}) {
    const credential = await resolveVK(params);
    if (credential.status !== 'missing_api_key') return credential;

    if (!rmbgAuthorization) {
        const clientType = clientTypePattern.test(params.clientType ?? '') ? params.clientType : 'agent';
        rmbgAuthorization = authorizeRmbg(clientType).finally(() => { rmbgAuthorization = undefined; });
    }
    return rmbgAuthorization;
}

export async function cancelVKAuthorization() {
    try {
        const session = await readPendingSession();
        if (session) {
            await requestDeviceApi('cancel', { authorizationId: session.authorizationId, codeVerifier: session.codeVerifier });
        }
        await rm(sessionPath, { force: true });
        return { success: true, status: 'authorization_cancelled', message: '本次官网授权已关闭。' };
    } catch {
        return { success: false, status: 'authorization_unavailable', message: '暂时无法取消官网授权。授权到期后会自动失效。' };
    }
}
