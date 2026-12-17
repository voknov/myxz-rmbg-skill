import { parseArgs } from 'node:util';
import { resolveVK, vkConfigPath, vkManagementUrl } from '../vk.js';
import { startBrowserVKSetup } from './vk-browser.mjs';
import {
    cancelVKAuthorization,
    completeVKAuthorization,
    ensureRmbgVK,
    startVKAuthorization
} from './vk-authorization.mjs';

async function checkVK() {
    const credential = await resolveVK();
    if (credential.vk) {
        return {
            success: true,
            status: 'ready',
            source: credential.source,
            configPath: credential.configPath ?? vkConfigPath
        };
    }
    return { success: false, ...credential, configPath: vkConfigPath, vkSignupUrl: vkManagementUrl };
}

async function setupVKInBrowser() {
    if (process.env.RMBG_VK?.trim()) {
        return {
            success: false,
            status: 'vk_managed_by_environment',
            message: '当前运行环境通过 RMBG_VK 提供 VK。请在宿主的私密设置中更新该变量。'
        };
    }
    try {
        return await startBrowserVKSetup();
    } catch {
        return { success: false, status: 'vk_setup_unavailable', message: '当前运行环境无法启动本机 VK 配置页。' };
    }
}

function invalidParams(message) {
    return { success: false, status: 'invalid_params', message };
}

async function removeBackground(args) {
    let values;
    try {
        ({ values } = parseArgs({
            args,
            options: {
                input: { type: 'string', multiple: true },
                client: { type: 'string' },
                'background-color': { type: 'string' },
                'save-dir': { type: 'string' }
            }
        }));
    } catch {
        return invalidParams('参数无效。请参照 SKILL.md 中的 rmbg 命令。');
    }
    if (!values.input?.some(input => input.trim())) {
        return invalidParams('请用 --input 指定图片、目录或图片 URL。');
    }

    const credential = await ensureRmbgVK({ clientType: values.client });
    if (!credential.vk) return { success: false, ...credential };

    let run;
    try {
        ({ default: run } = await import('../index.js'));
    } catch (error) {
        if (!['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error.code)) throw error;
        return {
            success: false,
            status: 'missing_dependencies',
            message: '请在完整的技能目录运行 npm install --no-audit --no-fund，再重试。'
        };
    }
    return run({
        input: values.input.length === 1 ? values.input[0] : values.input,
        saveDir: values['save-dir'],
        backgroundColor: values['background-color'],
        config: { vk: credential.vk }
    });
}

const [command, ...args] = process.argv.slice(2);
const commands = {
    'check-vk': { execute: checkVK, maxArgs: 0 },
    'start-vk-authorization': { execute: startVKAuthorization, maxArgs: 1 },
    'complete-vk-authorization': { execute: completeVKAuthorization, maxArgs: 0 },
    'cancel-vk-authorization': { execute: cancelVKAuthorization, maxArgs: 0 },
    'setup-vk-browser': { execute: setupVKInBrowser, maxArgs: 0 }
};

let result;
try {
    if (command === 'rmbg') {
        result = await removeBackground(args);
    } else if (Object.hasOwn(commands, command) && args.length <= commands[command].maxArgs) {
        result = await commands[command].execute(...args);
    } else {
        result = invalidParams('可用命令：check-vk、start-vk-authorization、complete-vk-authorization、cancel-vk-authorization、setup-vk-browser、rmbg --input <图片路径或 URL>。');
    }
} catch {
    result = { success: false, status: 'execution_error', message: '执行失败。请检查 Node.js 环境、技能文件和保存目录。' };
}
process.exitCode = result.success ? 0 : 1;
console.log(JSON.stringify(result));
