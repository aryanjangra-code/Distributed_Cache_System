'use strict';

const crypto = require('node:crypto');

function redact(value) {
    if (typeof value !== 'string') return value;
    let text = value;
    text = text.replace(/(mongodb(?:\+srv)?:\/\/[^:\s]+:)[^@\s]+(@)/gi, '$1***$2');
    text = text.replace(/(x-admin-token[=:]\s*)[^\s,&]+/gi, '$1[REDACTED]');
    text = text.replace(/(NODE_SECRET|ADMIN_TOKEN|MONGO(?:DB)?_URI)\s*[:=]\s*[^\s,]+/gi, '$1=[REDACTED]');
    return text;
}

function createLogger({ level = 'info', logQueries = false, production = false } = {}) {
    const levels = { debug: 10, info: 20, warn: 30, error: 40 };
    const minimum = levels[level] || levels.info;
    function emit(levelName, message, fields) {
        if ((levels[levelName] || 20) < minimum) return;
        const safeMessage = typeof message === 'string' ? redact(message) : message;
        if (production) {
            const record = { level: levelName, message: typeof safeMessage === 'string' ? safeMessage : String(safeMessage) };
            if (fields && typeof fields === 'object') {
                for (const [key, value] of Object.entries(fields)) {
                    record[key] = redact(typeof value === 'string' ? value : JSON.stringify(value));
                }
            }
            console.log(JSON.stringify(record));
        } else {
            const prefix = levelName === 'info' ? '' : `${levelName.toUpperCase()} `;
            if (fields) console.log(`${prefix}${String(safeMessage)} ${JSON.stringify(fields)}`);
            else console.log(`${prefix}${String(safeMessage)}`);
        }
    }
    return {
        log(message, fields) { emit('info', message, fields); },
        debug(message, fields) { emit('debug', message, fields); },
        warn(message, fields) { emit('warn', message, fields); },
        error(message, fields) { emit('error', message, fields); },
        logQuery(query) {
            if (logQueries) emit('info', 'Search query', { query: redact(String(query)) });
            else {
                const hash = crypto.createHash('sha256').update(String(query)).digest('hex').slice(0, 12);
                emit('debug', 'Search cache key', { keyHash: hash });
            }
        }
    };
}

module.exports = { createLogger, redact };
