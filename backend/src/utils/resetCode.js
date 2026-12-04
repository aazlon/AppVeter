const crypto = require('crypto');
const Keys = require('../config/Keys');


// Los códigos de recuperación son de 8 dígitos: solo 10^8 combinaciones, así
// que nunca se guardan en claro. Se almacena un HMAC-SHA256 con un secreto del
// servidor, de forma que quien obtenga la base de datos (un backup, una
// inyección en otro punto) no pueda recuperar ni adivinar el código.
const RESET_CODE_LENGTH = 8;
const RESET_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_RESET_ATTEMPTS = 5;

function resetCodePepper() {
    return process.env.RESET_CODE_PEPPER || Keys.secretOrKey || '';
}

function hashResetCode(code) {
    const secret = resetCodePepper();
    if (!secret) {
        throw new Error('RESET_CODE_PEPPER/JWT_SECRET no está definido: no se pueden hashear los códigos');
    }
    return crypto.createHmac('sha256', secret).update(String(code).trim()).digest('hex');
}

// Comparación en tiempo constante sobre los digests hexadecimales.
function safeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
    if (a.length !== b.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
    } catch (_) {
        return false;
    }
}

function resetCodeMatches(code, storedHash) {
    if (!storedHash) return false;
    let hash;
    try {
        hash = hashResetCode(code);
    } catch (_) {
        return false;
    }
    return safeEqualHex(hash, String(storedHash));
}

function generateResetCode() {
    const min = 10 ** (RESET_CODE_LENGTH - 1);
    const max = 10 ** RESET_CODE_LENGTH;
    return crypto.randomInt(min, max).toString();
}

function resetCodeExpiry(now = Date.now()) {
    return new Date(now + RESET_CODE_TTL_MS);
}

module.exports = {
    RESET_CODE_LENGTH,
    RESET_CODE_TTL_MS,
    MAX_RESET_ATTEMPTS,
    hashResetCode,
    safeEqualHex,
    resetCodeMatches,
    generateResetCode,
    resetCodeExpiry
};
