'use strict';

/**
 * 本机豆包页面调试端口的只读探活：请求 /json/version 看端口通不通。
 * 不连接页面、不操作界面、不读写画布数据。
 */

const DEFAULT_PORT = Number(process.env.DOUBAO_CDP_PORT) || 9333;

async function probeCdp(port = DEFAULT_PORT) {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`读取调试端口版本失败（${response.status}）`);
  return response.json();
}

module.exports = { probeCdp };