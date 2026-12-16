'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname);
const nodeIds = ['node-a', 'node-b', 'node-c'];
const children = new Map();
let shuttingDown = false;

function readInt(name, fallback, min, max) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} is invalid`);
    }
    return value;
}

function spawnNode(id, port) {
    if (shuttingDown) return;
    const child = spawn(process.execPath, [path.join(root, 'cache-node.js')], {
        cwd: root,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            NODE_ID: id,
            NODE_HOST: '127.0.0.1',
            NODE_PORT: String(port)
        },
        stdio: 'inherit'
    });
    children.set(id, child);
    child.once('exit', (code, signal) => {
        children.delete(id);
        if (shuttingDown) return;
        setTimeout(() => {
            if (!shuttingDown) spawnNode(id, port);
        }, 1000);
    });
}

function stopAll() {
    shuttingDown = true;
    for (const child of children.values()) child.kill('SIGTERM');
}

function main() {
    if (!process.env.NODE_SECRET) throw new Error('NODE_SECRET is required');
    if (!process.env.ADMIN_TOKEN) throw new Error('ADMIN_TOKEN is required');
    if (!process.env.CORS_ORIGINS) throw new Error('CORS_ORIGINS is required');
    const gatewayPort = readInt('PORT', 3000, 1, 65535);
    const nodePortBase = readInt('PROD_NODE_PORT_BASE', 7001, 1, 65533);
    const nodes = nodeIds.map((id, index) => ({
        id,
        port: nodePortBase + index
    }));
    nodes.forEach((node) => spawnNode(node.id, node.port));

    const gateway = spawn(process.execPath, [path.join(root, 'server.js')], {
        cwd: root,
        env: {
            ...process.env,
            NODE_ENV: 'production',
            PORT: String(gatewayPort),
            CACHE_MODE: 'cluster',
            NODES: nodes.map((node) => `${node.id}@127.0.0.1:${node.port}`).join(',')
        },
        stdio: 'inherit'
    });
    gateway.once('exit', (code) => {
        if (shuttingDown) return;
        stopAll();
        process.exitCode = code || 1;
    });
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => {
            if (shuttingDown) {
                process.exit(1);
            }
            stopAll();
            gateway.kill('SIGTERM');
        });
    }
}

try {
    main();
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
