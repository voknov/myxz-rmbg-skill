import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hostedDataDir = process.env.VOKWA_SKILL_DATA_DIR;
const hasHostedDataDir = Boolean(hostedDataDir && path.isAbsolute(hostedDataDir));
const vkConfigDir = hasHostedDataDir
    ? hostedDataDir
    : path.join(homedir(), '.pictech', 'myxz-rmbg');
export const vkConfigPath = path.join(vkConfigDir, 'vk');
const legacyVKPath = fileURLToPath(new URL('./.vk_config_rmbg', import.meta.url));
export const vkManagementUrl = 'https://www.pictech.cc/picts/usercenter?defaultView=skill_mgmt';

export async function resolveVK(params = {}) {
    const candidates = [
        [params.config?.vk, 'config'],
        [params.vk, 'parameter'],
        [process.env.RMBG_VK, 'environment']
    ];

    for (const [value, source] of candidates) {
        if (typeof value === 'string' && value.trim()) {
            return { vk: value.trim(), source };
        }
    }

    const configPaths = hasHostedDataDir ? [vkConfigPath] : [vkConfigPath, legacyVKPath];
    for (const configPath of configPaths) {
        try {
            const vk = (await readFile(configPath, 'utf8')).trim();
            if (vk) return { vk, source: 'local_file', configPath };
        } catch (error) {
            if (error.code !== 'ENOENT') {
                return {
                    status: 'vk_config_unreadable',
                    message: `无法读取 VK 配置文件 ${configPath}。请确认运行账户可以读取该文件。`
                };
            }
        }
    }

    return {
        status: 'missing_api_key',
        message: '未配置妙言小智 VK。执行抠图时可发起官网授权。'
    };
}

export async function writePrivateFile(filePath, contents) {
    await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
    try {
        await writeFile(temporaryPath, contents, { flag: 'wx', mode: 0o600 });
        await rename(temporaryPath, filePath);
    } finally {
        await rm(temporaryPath, { force: true }).catch(() => {});
    }
}

export function saveVK(vk) {
    return writePrivateFile(vkConfigPath, `${vk}\n`);
}
