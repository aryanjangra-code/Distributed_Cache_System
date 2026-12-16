'use strict';

const { spawn } = require('node:child_process');
const { spawnSync } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname);
const host = '127.0.0.1';
const nodeIds = ['node-a', 'node-b', 'node-c'];
const children = [];
let shuttingDown = false;
let shutdownPromise;

function readPort(name, fallback) {
    const raw = process.env[name];
    const port = raw === undefined ? fallback : Number(raw);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new RangeError(`${name} must be an integer between 1 and 65535`);
    }
    return port;
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRunning(child) {
    return Boolean(child.pid) && child.exitCode === null && child.signalCode === null;
}

function waitForExit(child) {
    if (!isRunning(child)) return Promise.resolve();
    return new Promise((resolve) => child.once('exit', resolve));
}

function stopAll() {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
        const running = children.filter(({ child }) => isRunning(child));
        running.forEach(({ child }) => child.kill('SIGTERM'));
        let timeout;
        await Promise.race([
            Promise.all(running.map(({ child }) => waitForExit(child))),
            new Promise((resolve) => {
                timeout = setTimeout(resolve, 5000);
            })
        ]);
        clearTimeout(timeout);
        running
            .filter(({ child }) => isRunning(child))
            .forEach(({ child }) => child.kill('SIGKILL'));
        await Promise.all(running.map(({ child }) => waitForExit(child)));
    })();
    return shutdownPromise;
}

function startProcess(name, args, cwd, env) {
    const child = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' });
    children.push({ name, child });
    child.once('error', (error) => {
        console.error(`${name} failed to start: ${error.message}`);
        process.exitCode = 1;
        void stopAll();
    });
    child.once('exit', (code, signal) => {
        if (shuttingDown) return;
        console.error(`${name} exited unexpectedly (${signal || `code ${code}`}).`);
        process.exitCode = code || 1;
        void stopAll();
    });
    return child;
}

function ensureDependencies() {
    const backendEntrypoint = path.join(root, 'node_modules', 'express', 'index.js');
    const viteEntrypoint = path.join(root, 'frontend', 'node_modules', 'vite', 'bin', 'vite.js');

    const installs = [];
    if (!fs.existsSync(backendEntrypoint)) installs.push(['Backend', root, ['install']]);
    if (!fs.existsSync(viteEntrypoint)) installs.push(['Frontend', path.join(root, 'frontend'), ['install']]);

    for (const [name, cwd, args] of installs) {
        console.log(`Installing ${name.toLowerCase()} dependencies...`);
        const result = spawnSync('npm', args, {
            cwd,
            stdio: 'inherit',
            env: process.env
        });
        if (result.error) throw result.error;
        if (result.status !== 0) {
            throw new Error(`${name} dependency installation exited with code ${result.status}`);
        }
    }

    if (!fs.existsSync(backendEntrypoint)) {
        throw new Error('Backend dependencies are missing after npm install.');
    }
    if (!fs.existsSync(viteEntrypoint)) {
        throw new Error('Frontend dependencies are missing after npm install.');
    }
}

async function assertPortAvailable(port, name) {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', (error) => {
            reject(new Error(`${name} port ${port} is unavailable: ${error.message}`));
        });
        server.listen(port, host, () => {
            server.close((error) => error ? reject(error) : resolve());
        });
    });
}

async function waitForTcp(port, name, child, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (shuttingDown) throw new Error('Startup interrupted');
        if (!isRunning(child)) throw new Error(`${name} exited before becoming ready`);
        const connected = await new Promise((resolve) => {
            const socket = net.createConnection({ host, port });
            socket.setTimeout(500);
            socket.once('connect', () => {
                socket.destroy();
                resolve(true);
            });
            socket.once('error', () => resolve(false));
            socket.once('timeout', () => {
                socket.destroy();
                resolve(false);
            });
        });
        if (connected) return;
        await delay(100);
    }
    throw new Error(`${name} did not become ready on port ${port} within ${timeoutMs}ms`);
}

async function waitForGateway(url, child, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (shuttingDown) throw new Error('Startup interrupted');
        if (!isRunning(child)) throw new Error('Gateway exited before becoming ready');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1000);
        try {
            const response = await fetch(url, { signal: controller.signal });
            if (response.ok) return;
        } catch {
            // The gateway may still be starting; retry until the startup deadline.
        } finally {
            clearTimeout(timer);
        }
        await delay(200);
    }
    throw new Error(`Gateway did not become ready at ${url} within ${timeoutMs}ms`);
}

async function waitForFrontend(url, child, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (shuttingDown) throw new Error('Startup interrupted');
        if (!isRunning(child)) throw new Error('Frontend exited before becoming ready');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1000);
        try {
            const response = await fetch(url, { signal: controller.signal });
            if (response.ok) return;
        } catch {
            // Vite may still be starting.
        } finally {
            clearTimeout(timer);
        }
        await delay(200);
    }
    throw new Error(`Frontend did not become ready at ${url} within ${timeoutMs}ms`);
}

async function main() {
    ensureDependencies();
    const apiPort = readPort('DEMO_API_PORT', 3000);
    const frontendPort = readPort('DEMO_FRONTEND_PORT', 5173);
    const nodePortBase = readPort('DEMO_NODE_PORT_BASE', 7001);
    const nodePorts = nodeIds.map((_id, index) => nodePortBase + index);
    if (nodePorts.some((port) => port > 65535)) {
        throw new RangeError('DEMO_NODE_PORT_BASE must leave room for three node ports');
    }
    const ports = [
        [apiPort, 'Gateway'],
        [frontendPort, 'Frontend'],
        ...nodePorts.map((port, index) => [port, `Cache node ${nodeIds[index]}`])
    ];
    if (new Set(ports.map(([port]) => port)).size !== ports.length) {
        throw new Error('Demo services must use different ports');
    }

    const viteEntrypoint = path.join(root, 'frontend', 'node_modules', 'vite', 'bin', 'vite.js');
    if (!fs.existsSync(viteEntrypoint)) {
        throw new Error('Frontend dependencies are missing; run npm --prefix frontend install first.');
    }
    for (const [port, name] of ports) {
        await assertPortAvailable(port, name);
    }

    const secret = process.env.DEMO_NODE_SECRET || 'dev-secret';
    const nodeConfigs = nodeIds.map((id, index) => ({
        id,
        port: nodePorts[index]
    }));

    for (const node of nodeConfigs) {
        const child = startProcess(
            `Cache node ${node.id}`,
            [path.join(root, 'cache-node.js')],
            root,
            {
                ...process.env,
                NODE_ID: node.id,
                NODE_HOST: host,
                NODE_PORT: String(node.port),
                NODE_SECRET: secret
            }
        );
        await waitForTcp(node.port, `Cache node ${node.id}`, child);
    }

    const gateway = startProcess(
        'Gateway',
        [path.join(root, 'server.js')],
        root,
        {
            ...process.env,
            PORT: String(apiPort),
            CACHE_MODE: 'cluster',
            NODES: nodeConfigs.map((node) => `${node.id}@${host}:${node.port}`).join(','),
            NODE_SECRET: secret,
            CACHE_NODE_TIMEOUT_MS: process.env.DEMO_CACHE_NODE_TIMEOUT_MS || '500',
            CACHE_CONNECT_TIMEOUT_MS: process.env.DEMO_CACHE_NODE_TIMEOUT_MS || '500',
            CACHE_HEALTH_INTERVAL_MS: '1000',
            CACHE_VNODES: '150',
            CORS_ORIGINS: process.env.CORS_ORIGINS || `http://${host}:${frontendPort}`
        }
    );
    await waitForGateway(`http://${host}:${apiPort}/api/health`, gateway);

    const frontend = startProcess(
        'Frontend',
        [viteEntrypoint, '--host', host, '--port', String(frontendPort), '--strictPort'],
        path.join(root, 'frontend'),
        {
            ...process.env,
            VITE_API_URL: `http://${host}:${apiPort}`
        }
    );
    await waitForFrontend(`http://${host}:${frontendPort}/`, frontend);

    console.log('\nCacheGrid demo is ready:');
    console.log(`  Frontend: http://${host}:${frontendPort}`);
    console.log(`  Gateway:  http://${host}:${apiPort}`);
    console.log(`  Nodes:    ${nodeConfigs.map((node) => `${node.id}:${node.port}`).join(', ')}`);
    console.log('Press Ctrl+C to stop all demo processes.');
}

process.once('SIGINT', () => {
    process.exitCode = 0;
    void stopAll();
});
process.once('SIGTERM', () => {
    process.exitCode = 0;
    void stopAll();
});

main().catch(async (error) => {
    if (!shuttingDown) {
        console.error(`Demo startup failed: ${error.message}`);
        process.exitCode = 1;
    }
    await stopAll();
});
