'use strict';

const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 200;
const MAX_RESPONSE_LINE_BYTES = 4 * 1024 * 1024;

class TcpCacheClient {
    constructor({
        host,
        port,
        secret = '',
        timeoutMs = DEFAULT_TIMEOUT_MS,
        connectTimeoutMs = timeoutMs,
        logger = console
    }) {
        this.host = host;
        this.port = port;
        this.secret = secret;
        this.timeoutMs = timeoutMs;
        this.connectTimeoutMs = connectTimeoutMs;
        this.logger = logger;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            throw new RangeError('timeoutMs must be a positive finite number');
        }
        if (!Number.isFinite(connectTimeoutMs) || connectTimeoutMs <= 0) {
            throw new RangeError('connectTimeoutMs must be a positive finite number');
        }

        this.socket = null;
        this.buffer = Buffer.alloc(0);
        this.pending = new Map();
        this.nextId = 1;
        this.authenticated = false;
        this.connectPromise = null;
        this.connected = false;
    }

    connect() {
        if (this.connected) return Promise.resolve();
        if (this.connectPromise) return this.connectPromise;

        this.connectPromise = new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: this.host, port: this.port });
            const connectTimer = setTimeout(() => {
                socket.destroy(
                    new Error(`Cache connection timed out after ${this.connectTimeoutMs}ms`)
                );
            }, this.connectTimeoutMs);
            socket.setEncoding('utf8');
            this.socket = socket;

            socket.once('connect', () => {
                clearTimeout(connectTimer);
                this.connected = true;
                socket.setKeepAlive(true);
                if (this.secret) {
                    this._sendRequest('AUTH', { secret: this.secret })
                        .then((response) => {
                            if (!response.ok) {
                                socket.destroy();
                                reject(new Error(response.error?.message || 'AUTH failed'));
                                return;
                            }
                            this.authenticated = true;
                            resolve();
                        })
                        .catch(reject);
                } else {
                    this.authenticated = true;
                    resolve();
                }
            });

            socket.on('data', (chunk) => this._onData(chunk));
            socket.once('error', (error) => {
                clearTimeout(connectTimer);
                this._onDisconnect(error);
                reject(error);
            });
            socket.once('close', () => {
                clearTimeout(connectTimer);
                this._onDisconnect();
            });
        }).finally(() => {
            this.connectPromise = null;
        });

        return this.connectPromise;
    }

    close() {
        if (!this.socket || this.socket.destroyed) return Promise.resolve();

        this.connected = false;
        this.authenticated = false;
        return new Promise((resolve) => {
            this.socket.once('close', resolve);
            this.socket.end();
        });
    }

    _onDisconnect(error) {
        this.connected = false;
        this.authenticated = false;
        this.buffer = Buffer.alloc(0);
        if (error) {
            this.logger.error(`TCP cache node ${this.host}:${this.port} disconnected: ${error.message}`);
        }
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error || new Error('TCP cache node disconnected'));
        }
        this.pending.clear();
    }

    _onData(chunk) {
        this.buffer = this.buffer.length === 0
            ? Buffer.from(chunk, 'utf8')
            : Buffer.concat([this.buffer, Buffer.from(chunk, 'utf8')]);

        while (this.buffer.length > 0) {
            const newline = this.buffer.indexOf(0x0a);
            if (newline === -1) {
                if (this.buffer.length > MAX_RESPONSE_LINE_BYTES) {
                    this.socket.destroy();
                }
                break;
            }
            if (newline + 1 > MAX_RESPONSE_LINE_BYTES) {
                this.socket.destroy();
                break;
            }

            let lineEnd = newline;
            if (lineEnd > 0 && this.buffer[lineEnd - 1] === 0x0d) lineEnd -= 1;
            const line = this.buffer.subarray(0, lineEnd).toString('utf8');
            this.buffer = this.buffer.subarray(newline + 1);

            let response;
            try {
                response = JSON.parse(line);
            } catch {
                for (const pending of this.pending.values()) {
                    clearTimeout(pending.timer);
                    pending.reject(new Error('Invalid JSON response from cache node'));
                }
                this.pending.clear();
                this.socket.destroy();
                break;
            }

            const pending = this.pending.get(response.id);
            if (!pending) continue;
            clearTimeout(pending.timer);
            this.pending.delete(response.id);
            pending.resolve(response);
        }
    }

    request(cmd, fields = {}, timeoutMs = this.timeoutMs) {
        return this.connect().then(() => this._sendRequest(cmd, fields, timeoutMs));
    }

    _sendRequest(cmd, fields = {}, timeoutMs = this.timeoutMs) {
        return new Promise((resolve, reject) => {
            if (!this.socket || this.socket.destroyed) {
                reject(new Error('TCP cache connection is not available'));
                return;
            }

            const id = this.nextId;
            this.nextId = this.nextId === Number.MAX_SAFE_INTEGER ? 1 : this.nextId + 1;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Cache request timed out after ${this.timeoutMs}ms`));
            }, timeoutMs);
            timer.unref();

            this.pending.set(id, { resolve, reject, timer });
            this.socket.write(`${JSON.stringify({ id, cmd, ...fields })}\n`);
        });
    }
}

module.exports = { TcpCacheClient, DEFAULT_TIMEOUT_MS, MAX_RESPONSE_LINE_BYTES };
