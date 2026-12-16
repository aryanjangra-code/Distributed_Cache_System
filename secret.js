'use strict';

const crypto = require('node:crypto');

function secretsMatch(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    return crypto.timingSafeEqual(
        crypto.createHash('sha256').update(provided, 'utf8').digest(),
        crypto.createHash('sha256').update(expected, 'utf8').digest()
    );
}

module.exports = { secretsMatch };
