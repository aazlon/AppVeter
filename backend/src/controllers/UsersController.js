const User = require('../models/User');
const Rol = require('../models/Rol');
const jwt = require('jsonwebtoken');
const Keys = require('../config/Keys');
const bcrypt = require('bcrypt');
const { pool } = require('../config/Config');
const { sendResetCode } = require('../services/MailerService');
const { enqueueEmail } = require('../services/EmailQueue');
const { parsePagination, buildPagination } = require('../utils/pagination');
const { imageToDataUrl } = require('../middleware/upload');
const { hasRole, extractTokens } = require('../middleware/auth');
const { revokeToken, revokeAllForUser } = require('../utils/tokenRevocation');
const {
    MAX_RESET_ATTEMPTS,
    generateResetCode,
    hashResetCode,
    safeEqualHex,
    resetCodeMatches,
    resetCodeExpiry
} = require('../utils/resetCode');
const logger = require('../utils/logger');

const RESET_TOKEN_EXPIRES_IN = process.env.RESET_TOKEN_EXPIRES_IN || '15m';

// El token de restablecimiento no lleva el código en claro (cualquiera que lo
// intercepte lo leería): lleva su HMAC, que solo sirve para compararlo contra
// el hash guardado en la base de datos.
function signResetToken(email, codeHash) {
    return jwt.sign(
        { purpose: 'password-reset', email, codeHash },
        Keys.secretOrKey,
        { expiresIn: RESET_TOKEN_EXPIRES_IN }
    );
}

const RESET_ERROR_MESSAGES = {
    missing: 'Código inválido',
    invalid: 'Código inválido',
    expired: 'El código ha expirado. Solicita uno nuevo.',
    attempts: 'Demasiados intentos. Solicita un código nuevo.'
};

const RESET_TOKEN_ERROR_MESSAGES = {
    missing: 'El código de restablecimiento ya no es válido. Solicita uno nuevo.',
    invalid: 'El código de restablecimiento ya no es válido. Solicita uno nuevo.',
    expired: 'El tiempo para completar el restablecimiento expiró. Solicita un código nuevo.',
    attempts: 'Demasiados intentos de verificación. Solicita un código nuevo.'
};

function findResetUser(email) {
    return new Promise((resolve, reject) => {
        User.findByEmailWithReset(email, (err, user) => (err ? reject(err) : resolve(user)));
    });
}

function incrementResetAttempts(email) {
    return new Promise((resolve, reject) => {
        User.incrementResetAttempts(email, (err) => (err ? reject(err) : resolve()));
    });
}

function invalidateResetCode(email) {
    return new Promise((resolve, reject) => {
        User.invalidateResetCode(email, (err) => (err ? reject(err) : resolve()));
    });
}

// Valida un código aplicando primero el contador de intentos y la expiración y
// solo después comparando el código. Así la rama del resetToken tampoco puede
// saltarse ninguna de las dos comprobaciones.
// `submitted` es { code } (lo que escribió el usuario) o { codeHash } (del JWT).
async function checkResetCode(email, submitted) {
    const user = await findResetUser(email);
    if (!user || !user.reset_code) {
        return { ok: false, reason: 'missing' };
    }

    if (Number(user.reset_code_attempts || 0) >= MAX_RESET_ATTEMPTS) {
        await invalidateResetCode(email);
        return { ok: false, reason: 'attempts' };
    }

    if (!user.reset_code_expires || Date.now() > new Date(user.reset_code_expires).getTime()) {
        await invalidateResetCode(email);
        return { ok: false, reason: 'expired' };
    }

    const matches = submitted && typeof submitted.codeHash === 'string'
        ? safeEqualHex(submitted.codeHash, String(user.reset_code))
        : resetCodeMatches(submitted ? submitted.code : '', user.reset_code);

    if (!matches) {
        const attempts = Number(user.reset_code_attempts || 0) + 1;
        await incrementResetAttempts(email);
        if (attempts >= MAX_RESET_ATTEMPTS) {
            await invalidateResetCode(email);
            return { ok: false, reason: 'attempts' };
        }
        return { ok: false, reason: 'invalid' };
    }

    return { ok: true, user };
}

function validatePasswordStrength(password) {
    if (typeof password !== 'string' || password.length < 8) {
        return 'La contraseña debe tener al menos 8 caracteres.';
    }
    if (password.length > 72) {
        return 'La contraseña no puede exceder 72 caracteres.';
    }
    if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
        return 'La contraseña debe incluir mayúsculas, minúsculas y números.';
    }
    return null;
}

function cookieMaxAgeMs() {
    const raw = process.env.JWT_EXPIRES_IN || Keys.expiresIn || '8h';
    const match = /^(\d+)([smhd])$/i.exec(String(raw).trim());
    if (!match) return 8 * 60 * 60 * 1000;
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    const multipliers = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
    return value * multipliers[unit];
}

function sessionCookieOptions() {
    const isProduction = process.env.NODE_ENV === 'production';
    return {
        httpOnly: true,
        secure: isProduction,
        // El frontend (Vercel) y la API están en sitios distintos, así que la
        // cookie de sesión solo viaja en peticiones cruzadas con
        // SameSite=None (que exige Secure).
        sameSite: isProduction ? 'none' : 'lax',
        path: '/',
        maxAge: cookieMaxAgeMs()
    };
}

function setSessionCookie(res, token) {
    res.cookie(Keys.cookieName, token, sessionCookieOptions());
}

function clearSessionCookie(res) {
    const { maxAge, ...options } = sessionCookieOptions();
    res.clearCookie(Keys.cookieName, options);
}

function sanitizeUser(user) {
    if (!user || typeof user !== 'object') return user;
    const clean = { ...user };
    delete clean.password;
    delete clean.reset_code;
    delete clean.reset_code_expires;
    delete clean.reset_code_attempts;
    return clean;
}

function validateUserFields(user) {
    if (!user.name || !user.name.trim()) return 'El nombre es obligatorio.';
    if (!user.lastname || !user.lastname.trim()) return 'El apellido es obligatorio.';
    if (!user.email || !user.email.trim()) return 'El correo electrónico es obligatorio.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email.trim())) return 'El correo electrónico no es válido.';
    if (!user.username || !user.username.trim()) return 'El nombre de usuario es obligatorio.';
    if (!user.cedula || !user.cedula.trim()) return 'La cédula es obligatoria.';
    if (!user.phone || !user.phone.trim()) return 'El teléfono es obligatorio.';
    if (!user.password) return 'La contraseña es obligatoria.';
    return validatePasswordStrength(user.password);
}

function handleDuplicateError(err) {
    if (err.code === 'ER_DUP_ENTRY') {
        const msg = err.message || '';
        

        logger.warn({ err: { code: err.code, message: msg, sql: err.sql } }, 'MySQL duplicate entry error');
        

        
        const lowerMsg = msg.toLowerCase();
        

        if (lowerMsg.includes('email') || lowerMsg.includes('correo')) return { field: 'email', message: 'El correo electrónico ya está registrado.' };
        if (lowerMsg.includes('username') || lowerMsg.includes('usuario')) return { field: 'username', message: 'El nombre de usuario ya está en uso.' };
        if (lowerMsg.includes('cedula') || lowerMsg.includes('cédula') || lowerMsg.includes('ci')) return { field: 'cedula', message: 'La cédula ya está registrada.' };
        if (lowerMsg.includes('phone') || lowerMsg.includes('teléfono') || lowerMsg.includes('telefono')) return { field: 'phone', message: 'El teléfono ya está registrado.' };
        

        return { field: 'general', message: 'Ya existe un usuario con esos datos.' };
    }
    return null;
}

function signToken(user) {
    return jwt.sign(
        { id: user.id, email: user.email, roles: user.roles || [] },
        Keys.secretOrKey,
        { expiresIn: Keys.expiresIn }
    );
}

function createUserWithRole(user, roleId) {
    return new Promise((resolve, reject) => {
        pool.getConnection(async (err, connection) => {
            if (err) return reject(err);
            try {
                await new Promise((res, rej) => connection.beginTransaction((e) => (e ? rej(e) : res())));
                const insertId = await new Promise((res, rej) => {
                    User.create(user, (e, id) => (e ? rej(e) : res(id)), connection);
                });
                await new Promise((res, rej) => {
                    Rol.create(insertId, roleId, (e, id) => (e ? rej(e) : res(id)), connection);
                });
                await new Promise((res, rej) => connection.commit((e) => (e ? rej(e) : res())));
                connection.release();
                resolve(insertId);
            } catch (e) {
                await new Promise((r) => connection.rollback(() => r()));
                connection.release();
                reject(e);
            }
        });
    });
}

module.exports = {

    async updateProfileWithImage(req, res) {
        try {
            const { id } = req.params;

            if (String(req.user.id) !== String(id) && !hasRole(req, 'ADMINISTRADOR')) {
                return res.status(403).json({ success: false, message: 'No tienes permisos para modificar este perfil' });
            }

            const user = JSON.parse(req.body.user);
            if (req.files && req.files.length > 0) {
                user.image = await imageToDataUrl(req.files[0]);
            }

            User.update(id, user, (err) => {
                if (err) {
                    logger.error({ err }, 'Error actualizando perfil');
                    return res.status(500).json({ success: false, message: 'Hubo un error al actualizar el perfil' });
                }
                return res.status(200).json({ success: true, message: 'Perfil actualizado correctamente', data: user });
            });
        } catch (error) {
            if (error && error.status === 400) {
                return res.status(400).json({ success: false, message: error.message });
            }
            logger.error({ err: error }, 'Error general actualizando perfil');
            return res.status(500).json({ success: false, message: 'Error general actualizando perfil' });
        }
    },

    async register(req, res) {
        const user = req.body;
        const validationError = validateUserFields(user);
        if (validationError) {
            return res.status(400).json({ success: false, message: validationError });
        }

        try {
            const data = await createUserWithRole(user, 3);
            return res.status(201).json({
                success: true,
                message: 'El usuario se registró correctamente',
                data
            });
        } catch (err) {
            const dupError = handleDuplicateError(err);
            if (dupError) {
                return res.status(400).json({ success: false, field: dupError.field, message: dupError.message });
            }
            logger.error({ err }, 'Error en registro de usuario');
            return res.status(500).json({ success: false, message: 'Hubo un error con el registro del usuario' });
        }
    },

    async registerWithImage(req, res) {
        try {
            const user = JSON.parse(req.body.user);
            const validationError = validateUserFields(user);
            if (validationError) {
                return res.status(400).json({ success: false, message: validationError });
            }

            if (req.files && req.files.length > 0) {
                user.image = await imageToDataUrl(req.files[0]);
            }

            const userId = await createUserWithRole(user, 3);
            user.id = `${userId}`;
            const roleIds = await Rol.getRolesByUserId(userId);
            user.roles = roleIds.map((r) => ({ id: String(r.id), name: r.name }));
            delete user.password;

            return res.status(201).json({
                success: true,
                message: 'El usuario se registró correctamente',
                data: user
            });
        } catch (error) {
            if (error && error.status === 400) {
                return res.status(400).json({ success: false, message: error.message });
            }
            const dupError = handleDuplicateError(error);
            if (dupError) {
                return res.status(400).json({ success: false, field: dupError.field, message: dupError.message });
            }
            logger.error({ err: error }, 'Error general registrando usuario');
            return res.status(500).json({ success: false, message: 'Error general registrando usuario' });
        }
    },

    getProfile(req, res) {
        const { id } = req.params;

        if (!req.user || (String(req.user.id) !== String(id) && !hasRole(req, 'ADMINISTRADOR'))) {
            return res.status(403).json({ success: false, message: 'No tienes permisos para ver este perfil' });
        }

        User.findById(id, (err, user) => {
            if (err) {
                logger.error({ err }, 'Error al obtener el perfil');
                return res.status(500).json({ success: false, message: 'Error al obtener el perfil del usuario' });
            }
            if (!user) {
                return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
            }
            return res.status(200).json({ success: true, data: sanitizeUser(user) });
        });
    },

    forgotPassword(req, res) {
        const { email } = req.body;

        if (!email) {
            return res.status(400).json({ success: false, message: 'El correo electrónico es requerido' });
        }

        const genericResponse = {
            success: true,
            message: 'Si existe una cuenta con ese correo, recibirás un código de recuperación'
        };

        User.findByEmail(email, (err, user) => {
            if (err) {
                logger.error({ err }, 'Error al verificar el correo');
                return res.status(500).json({ success: false, message: 'Error al procesar la solicitud' });
            }
            if (!user) {
                return res.status(200).json(genericResponse);
            }

            const code = generateResetCode();
            const expires = resetCodeExpiry();

            let codeHash;
            try {
                codeHash = hashResetCode(code);
            } catch (hashError) {
                logger.error({ err: hashError }, 'No se pudo hashear el código de recuperación');
                return res.status(500).json({ success: false, message: 'Error al procesar la solicitud' });
            }

            User.saveResetCode(email, codeHash, expires, (errSave) => {
                if (errSave) {
                    logger.error({ err: errSave }, 'Error guardando código de recuperación');
                    return res.status(500).json({ success: false, message: 'Error al procesar la solicitud' });
                }

                enqueueEmail(() => sendResetCode(email, code))
                    .then(() => res.status(200).json(genericResponse))
                    .catch((emailError) => {
                        logger.error({ err: emailError }, 'Error encolando email');
                        return res.status(500).json({
                            success: false,
                            message: 'Error al enviar el correo electrónico. Verifica la configuración SMTP.'
                        });
                    });
            });
        });
    },

    async verifyResetCode(req, res) {
        const { email, code } = req.body;

        if (!email || !code) {
            return res.status(400).json({ success: false, message: 'El correo y el código son requeridos' });
        }

        try {
            const result = await checkResetCode(email, { code: String(code) });
            if (!result.ok) {
                return res.status(400).json({
                    success: false,
                    message: RESET_ERROR_MESSAGES[result.reason] || 'Código inválido'
                });
            }

            // Se firma el hash del código, nunca el código en claro.
            const resetToken = signResetToken(email, String(result.user.reset_code));
            return res.status(200).json({
                success: true,
                message: 'Código verificado correctamente',
                resetToken
            });
        } catch (error) {
            logger.error({ err: error }, 'Error al verificar el código');
            return res.status(500).json({ success: false, message: 'Error al verificar el código' });
        }
    },

    async resetPassword(req, res) {
        const { email, code, password, resetToken } = req.body;

        if (!email || !password || (!code && !resetToken)) {
            return res.status(400).json({ success: false, message: 'Todos los campos son requeridos' });
        }
        const passwordError = validatePasswordStrength(password);
        if (passwordError) {
            return res.status(400).json({ success: false, message: passwordError });
        }

        const finishReset = async (user) => {
            try {

                try {
                    await revokeAllForUser(user.id);
                } catch (revErr) {
                    logger.error({ err: revErr }, 'Error revocando sesiones al restablecer la contraseña');
                    return res.status(500).json({
                        success: false,
                        message: 'No se pudieron cerrar las sesiones abiertas. Intenta de nuevo.'
                    });
                }

                const hashedPassword = await bcrypt.hash(password, 10);
                User.updatePassword(user.id, hashedPassword, (errUpdate) => {
                    if (errUpdate) {
                        logger.error({ err: errUpdate }, 'Error actualizando contraseña');
                        return res.status(500).json({ success: false, message: 'Error al actualizar la contraseña' });
                    }
                    return res.status(200).json({ success: true, message: 'Contraseña actualizada correctamente' });
                });
            } catch (error) {
                logger.error({ err: error }, 'Error en bcrypt');
                return res.status(500).json({ success: false, message: 'Error al procesar la nueva contraseña' });
            }
        };


        const fail = (reason, usingToken) => {
            const messages = usingToken ? RESET_TOKEN_ERROR_MESSAGES : RESET_ERROR_MESSAGES;
            const body = { success: false, message: messages[reason] || 'Código inválido' };
            if (usingToken) body.resetTokenExpired = true;
            return res.status(400).json(body);
        };

        let submitted;
        if (resetToken) {
            let payload;
            try {
                payload = jwt.verify(String(resetToken), Keys.secretOrKey, { algorithms: ['HS256'] });
            } catch (tokenErr) {
                return res.status(400).json({
                    success: false,
                    resetTokenExpired: true,
                    message: 'El tiempo para completar el restablecimiento expiró. Solicita un código nuevo.'
                });
            }

            if (!payload || payload.purpose !== 'password-reset' || payload.email !== email || !payload.codeHash) {
                return res.status(400).json({
                    success: false,
                    resetTokenExpired: true,
                    message: 'Sesión de restablecimiento inválida. Solicita un código nuevo.'
                });
            }

            submitted = { codeHash: String(payload.codeHash) };
        } else {
            submitted = { code: String(code) };
        }

        try {
            // La misma validación para las dos ramas: contador de intentos,
            // expiración real del código en base de datos y comparación del hash.
            const result = await checkResetCode(email, submitted);
            if (!result.ok) {
                return fail(result.reason, Boolean(resetToken));
            }
            return finishReset(result.user);
        } catch (error) {
            logger.error({ err: error }, 'Error al verificar el código de restablecimiento');
            return res.status(500).json({ success: false, message: 'Error al verificar el código' });
        }
    },

    async registerReceptionist(req, res) {
        try {
            const user = JSON.parse(req.body.user);
            const validationError = validateUserFields(user);
            if (validationError) {
                return res.status(400).json({ success: false, message: validationError });
            }
            if (req.files && req.files.length > 0) {
                user.image = await imageToDataUrl(req.files[0]);
            }

            const userId = await createUserWithRole(user, 2);
            user.id = `${userId}`;
            delete user.password;
            return res.status(201).json({ success: true, message: 'Recepcionista registrado correctamente', data: user });
        } catch (error) {
            if (error && error.status === 400) {
                return res.status(400).json({ success: false, message: error.message });
            }
            const dupError = handleDuplicateError(error);
            if (dupError) {
                return res.status(400).json({ success: false, field: dupError.field, message: dupError.message });
            }
            logger.error({ err: error }, 'Error registrando recepcionista');
            return res.status(500).json({ success: false, message: 'Error general registrando recepcionista' });
        }
    },

    async registerVeterinarian(req, res) {
        try {
            const user = JSON.parse(req.body.user);
            const validationError = validateUserFields(user);
            if (validationError) {
                return res.status(400).json({ success: false, message: validationError });
            }
            if (req.files && req.files.length > 0) {
                user.image = await imageToDataUrl(req.files[0]);
            }

            const userId = await createUserWithRole(user, 4);
            user.id = `${userId}`;
            delete user.password;
            return res.status(201).json({ success: true, message: 'Veterinario registrado correctamente', data: user });
        } catch (error) {
            if (error && error.status === 400) {
                return res.status(400).json({ success: false, message: error.message });
            }
            const dupError = handleDuplicateError(error);
            if (dupError) {
                return res.status(400).json({ success: false, field: dupError.field, message: dupError.message });
            }
            logger.error({ err: error }, 'Error registrando veterinario');
            return res.status(500).json({ success: false, message: 'Error general registrando veterinario' });
        }
    },

    getReceptionists(req, res) {
        const pagination = parsePagination(req.query, { defaultLimit: 50 });
        User.getAllByRole(2, pagination, (err, result) => {
            if (err) {
                logger.error({ err }, 'Error al obtener recepcionistas');
                return res.status(500).json({ success: false, message: 'Error al obtener los recepcionistas' });
            }
            return res.status(200).json({
                success: true,
                data: result.rows,
                pagination: buildPagination(result.total, pagination.page, pagination.limit)
            });
        });
    },

    getVeterinarians(req, res) {
        const pagination = parsePagination(req.query, { defaultLimit: 50 });
        User.getAllByRole(4, pagination, (err, result) => {
            if (err) {
                logger.error({ err }, 'Error al obtener veterinarios');
                return res.status(500).json({ success: false, message: 'Error al obtener los veterinarios' });
            }
            return res.status(200).json({
                success: true,
                data: result.rows,
                pagination: buildPagination(result.total, pagination.page, pagination.limit)
            });
        });
    },

    deleteUser(req, res) {
        const { id } = req.params;
        User.delete(id, (err, data) => {
            if (err) {
                logger.error({ err }, 'Error al eliminar el usuario');
                return res.status(500).json({ success: false, message: 'Error al eliminar el usuario' });
            }
            if (data.affectedRows === 0) {
                return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
            }
            return res.status(200).json({ success: true, message: 'Usuario eliminado correctamente' });
        });
    },

    login(req, res) {
        const identifier = req.body.username_or_email;
        const password = req.body.password;
        const invalidCredentials = { success: false, message: 'Credenciales incorrectas' };

        User.findByUsernameOrEmail(identifier, async (err, myUser) => {
            if (err) {
                logger.error({ err }, 'Error en autenticación');
                return res.status(500).json({ success: false, message: 'Hubo un error con la autenticación del usuario' });
            }
            if (!myUser) {
                return res.status(401).json(invalidCredentials);
            }

            try {
                const isPasswordValid = await bcrypt.compare(password, myUser.password);

                if (!isPasswordValid) {
                    return res.status(401).json(invalidCredentials);
                }

                const roleIds = myUser.roles.map((r) => Number(r.id)).filter((n) => Number.isFinite(n));
                const token = signToken({ id: myUser.id, email: myUser.email, roles: roleIds });
                setSessionCookie(res, token);

                const data = {
                    id: myUser.id,
                    name: myUser.name,
                    lastname: myUser.lastname,
                    email: myUser.email,
                    username: myUser.username,
                    phone: myUser.phone,
                    cedula: myUser.cedula,
                    image: myUser.image,
                    roles: myUser.roles
                };

                // El JWT viaja solo en la cookie httpOnly: nunca en el body,
                // para que un XSS no pueda leerlo desde sessionStorage.
                return res.status(200).json({
                    success: true,
                    message: 'El usuario se autenticó correctamente',
                    data
                });
            } catch (error) {
                logger.error({ err: error }, 'Error procesando la autenticación');
                return res.status(500).json({ success: false, message: 'Error procesando la autenticación' });
            }
        });
    },

    async logout(req, res) {

        try {
            const tokens = [...new Set(extractTokens(req))];
            for (const token of tokens) {
                await revokeToken(token);
            }
        } catch (err) {
            logger.error({ err }, 'Error al revocar el token en el logout');
            return res.status(500).json({ success: false, message: 'No se pudo cerrar la sesión' });
        }
        clearSessionCookie(res);
        return res.status(200).json({ success: true, message: 'Sesión cerrada correctamente' });
    }
};
