/**
 * @local/chat-widget —— 本机 Strata 推理服务的「现场发现」。
 *
 * 为什么不能像 Ollama 那样「填个地址就完事」：Strata 桌面端**每次加载模型都新生成一把
 * API Key**（`native-control.mjs`：`randomBytes(32)`），并把它连同端口、模型名一起写进
 *
 *   `<用户目录>/.strata/data/native-instances/<uuid>.json`
 *
 * 也就是「正在跑的那一个实例」的现场文件。所以 provider = `strata` 时，插件从这份文件里
 * 读密钥与端口 —— 用户不用（也不可能）手工复制一把每次启动都变的密钥。
 *
 * 发现是**只读**的：读不到就返回空，绝不创建目录、绝不写文件。
 *
 * 覆盖目录（自检/迁移用）：环境变量 `STRATA_DATA_DIR`，默认 `~/.strata/data`。
 *
 * @module @local/chat-widget/host/strata
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Strata 模型服务的默认端口（`native-control.mjs` 的 `modelPort().defaultPort`）。 */
export const STRATA_DEFAULT_PORT = 18500;

/** 缓存多久。设置页一次渲染会问好几遍，没必要每次都扫盘；2 秒足够跟上 Strata 的启动/卸载。 */
const CACHE_MS = 2000;

/** 上一次扫描的结果。 */
let cache = { at: 0, instances: [] };

/**
 * 实例文件所在目录。
 * @returns {string} 绝对路径。
 */
function instancesDir() {
  const override = process.env.STRATA_DATA_DIR;
  const dataDir = typeof override === 'string' && override.trim() !== ''
    ? override.trim()
    : join(homedir(), '.strata', 'data');
  return join(dataDir, 'native-instances');
}

/**
 * 从一个基准地址里取出端口。
 * @param {string} baseUrl - 例如 `http://127.0.0.1:18500/v1`。
 * @returns {number} 端口；地址里没写端口时给 Strata 的默认端口。
 */
export function portOf(baseUrl) {
  try {
    const url = new URL(String(baseUrl ?? ''));
    const port = Number.parseInt(url.port, 10);
    return Number.isInteger(port) && port > 0 ? port : STRATA_DEFAULT_PORT;
  } catch {
    return STRATA_DEFAULT_PORT;
  }
}

/**
 * 扫一遍实例目录（带 2 秒缓存）。
 *
 * 只认「有 api_key 且 port 是整数」的文件 —— 缺这两样的多半是写了一半的临时文件。
 *
 * @returns {{port: number, apiKey: string, model: string, baseUrl: string, at: number}[]} 实例列表（新的在前）。
 */
export function readStrataInstances() {
  const now = Date.now();
  if (now - cache.at < CACHE_MS) return cache.instances;

  let names;
  try {
    names = readdirSync(instancesDir());
  } catch {
    // 目录不存在 = Strata 从没在这台机器上跑过（或还没加载过模型）：不是错误。
    cache = { at: now, instances: [] };
    return cache.instances;
  }

  const instances = [];
  for (const name of names) {
    if (name.endsWith('.json') === false) continue;
    const path = join(instancesDir(), name);
    try {
      const at = statSync(path).mtimeMs;
      const raw = JSON.parse(readFileSync(path, 'utf8'));
      if (raw === null || typeof raw !== 'object') continue;
      const port = Number(raw.port);
      const apiKey = typeof raw.api_key === 'string' ? raw.api_key.trim() : '';
      if (Number.isInteger(port) === false || port <= 0 || apiKey === '') continue;
      const model = typeof raw.model_name === 'string' && raw.model_name !== ''
        ? raw.model_name
        : Array.isArray(raw.aliases) && typeof raw.aliases[0] === 'string' ? raw.aliases[0] : '';
      instances.push({ port, apiKey, model, baseUrl: `http://127.0.0.1:${port}`, at });
    } catch {
      // 单个文件读不动/不是 JSON：跳过它，别让一个坏文件毁掉整次发现。
    }
  }
  instances.sort((a, b) => b.at - a.at);
  cache = { at: now, instances };
  return instances;
}

/**
 * 找出「这个地址对应的那个 Strata 实例」。
 *
 * 先按端口精确匹配；端口对不上但本机只有一个实例时就用它 —— 用户把地址留成默认的
 * 18500、Strata 却换了端口时，这条兜底能让对话照常工作。
 *
 * @param {string} baseUrl - 界面上填的接口地址。
 * @returns {object|null} 实例；没找到为 null。
 */
export function strataInstanceFor(baseUrl) {
  const instances = readStrataInstances();
  if (instances.length === 0) return null;
  const port = portOf(baseUrl);
  return instances.find((item) => item.port === port) ?? (instances.length === 1 ? instances[0] : null);
}

/**
 * 这个地址该用哪把密钥。
 * @param {string} baseUrl - 界面上填的接口地址。
 * @returns {string} 密钥；没发现 Strata 时是空串。
 */
export function strataApiKeyFor(baseUrl) {
  const instance = strataInstanceFor(baseUrl);
  return instance === null ? '' : instance.apiKey;
}

/**
 * 给设置页看的一行现场：Strata 在不在、在哪个端口、加载的是哪个模型。
 * @returns {{running: boolean, port: number|null, model: string}} 现场快照。
 */
export function strataSnapshot() {
  const instance = readStrataInstances()[0];
  if (instance === undefined) return { running: false, port: null, model: '' };
  return { running: true, port: instance.port, model: instance.model };
}
