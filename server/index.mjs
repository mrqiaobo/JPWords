#!/usr/bin/env node
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { openDb } from './db.mjs';
import { createApp, issuePairCode } from './app.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    port: Number(process.env.PORT || 8787),
    host: process.env.HOST || '127.0.0.1',
    data: process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(here, 'data', 'jpwords.db'),
    origins: (process.env.ALLOWED_ORIGINS || 'https://mrqiaobo.github.io')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    pairCode: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') args.port = Number(argv[++i]);
    else if (arg === '--host') args.host = argv[++i];
    else if (arg === '--data') args.data = resolve(argv[++i]);
    else if (arg === '--origins') {
      args.origins = argv[++i].split(',').map((value) => value.trim()).filter(Boolean);
    } else if (arg === '--pair-code') args.pairCode = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return args;
}

function usage() {
  console.log(`JPWords 同步服务

用法：
  node server/index.mjs [选项]

选项：
  --port <n>        监听端口（默认 8787）
  --host <addr>     监听地址（默认 127.0.0.1，交给 Caddy 反代）
  --data <path>     SQLite 文件路径（默认 server/data/jpwords.db）
  --origins <list>  允许的网页来源，逗号分隔（默认 https://mrqiaobo.github.io）
  --pair-code       生成一个一次性配对码后退出（第一台设备用）
  -h, --help        显示帮助`);
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  usage();
  process.exit(2);
}

if (args.help) {
  usage();
  process.exit(0);
}

const db = openDb(args.data);

if (args.pairCode) {
  const { code, expiresAt } = issuePairCode(db);
  console.log(`配对码：${code}`);
  console.log(`有效期至：${new Date(expiresAt).toLocaleString('zh-CN')}`);
  console.log('在网页「设置 → 同步」里输入服务器地址和这个配对码。');
  db.close();
  process.exit(0);
}

const app = createApp({ db, allowedOrigins: args.origins });
const server = createServer(app);

server.listen(args.port, args.host, () => {
  console.log(`JPWords 同步服务：http://${args.host}:${args.port}`);
  console.log(`数据库：${args.data}`);
  console.log(`允许来源：${args.origins.join(', ') || '（无）'}`);
});

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在关闭…`);
  server.close(() => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
