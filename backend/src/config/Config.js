const mysql = require('mysql2');
const fs = require('fs');
const path = require('path');

const dbName = process.env.DB_NAME || 'pets_products';
const isProductionEnv = process.env.NODE_ENV === 'production';
const dbSslEnabled = String(process.env.DB_SSL).toLowerCase() === 'true';
// En producción el certificado del servidor MySQL se verifica por defecto.
// DB_SSL_STRICT=false solo para servidores con certificado propio no confiable.
const dbSslStrict = process.env.DB_SSL_STRICT === undefined
    ? isProductionEnv
    : String(process.env.DB_SSL_STRICT).toLowerCase() === 'true';

if (dbSslEnabled && !dbSslStrict && isProductionEnv) {
    console.warn('DB_SSL_STRICT=false en producción: no se verifica el certificado del servidor MySQL.');
}

const baseConnectionOptions = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    connectTimeout: 60000,

    ...(dbSslEnabled ? { ssl: { rejectUnauthorized: dbSslStrict } } : {})
};

const pool = mysql.createPool({
    ...baseConnectionOptions,
    database: dbName,
    connectionLimit: Number(process.env.DB_POOL_LIMIT) || 50,
    waitForConnections: true,
    queueLimit: 200,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
});

pool.on('error', (err) => {
    console.error('Error en pool de conexiones:', err);
});

function getConnectionAsync() {
    return new Promise((resolve, reject) => {
        pool.getConnection((err, connection) => {
            if (err) reject(err);
            else resolve(connection);
        });
    });
}

function queryAsync(connection, sql, params = []) {
    const target = connection || pool;
    return new Promise((resolve, reject) => {
        target.query(sql, params, (err, res) => {
            if (err) reject(err);
            else resolve(res);
        });
    });
}

// Divide un script SQL en sentencias: quita comentarios y respeta los ';' que
// estén dentro de cadenas o identificadores entre comillas.
const splitStatements = (script) => {
    const cleaned = script
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split(/\r?\n/)
        .filter((line) => {
            const t = line.trim();
            return t.length > 0 && !t.startsWith('--') && !t.startsWith('#');
        })
        .join('\n');

    const statements = [];
    let current = '';
    let quote = null;

    for (let i = 0; i < cleaned.length; i++) {
        const char = cleaned[i];

        if (quote) {
            current += char;
            if (char === '\\' && quote !== '`') {
                if (i + 1 < cleaned.length) current += cleaned[++i];
                continue;
            }
            if (char === quote) quote = null;
            continue;
        }

        if (char === "'" || char === '"' || char === '`') {
            quote = char;
            current += char;
            continue;
        }

        if (char === ';') {
            if (current.trim().length > 0) statements.push(current.trim());
            current = '';
            continue;
        }

        current += char;
    }

    if (current.trim().length > 0) statements.push(current.trim());
    return statements;
};

const runScript = async (connection, script, ignoreCodes = []) => {
    const statements = splitStatements(script);
    for (const statement of statements) {
        try {
            await queryAsync(connection, statement);
        } catch (err) {
            if (ignoreCodes.includes(err.code || '')) continue;
            throw err;
        }
    }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RETRYABLE_DB_ERRORS = [
    'ECONNREFUSED',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENOTFOUND',
    'PROTOCOL_CONNECTION_LOST',
    'ER_CON_COUNT_ERROR'
];

// Crea la base de datos si no existe. Necesario en un MySQL/MariaDB recién
// instalado, donde el pool no puede conectarse todavía porque la BD no existe.
const ensureDatabase = async () => {
    const attempts = Number(process.env.DB_INIT_RETRIES) || 6;
    const delayMs = Number(process.env.DB_INIT_RETRY_DELAY_MS) || 3000;
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt++) {
        let connection;
        try {
            connection = await new Promise((resolve, reject) => {
                const conn = mysql.createConnection(baseConnectionOptions);
                conn.connect((err) => (err ? reject(err) : resolve(conn)));
            });

            const escapedName = dbName.replace(/`/g, '``');
            await queryAsync(
                connection,
                `CREATE DATABASE IF NOT EXISTS \`${escapedName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
            );
            return;
        } catch (err) {
            if (connection) connection.destroy();
            lastError = err;
            const retryable = RETRYABLE_DB_ERRORS.includes(err.code);

            if (!retryable || attempt === attempts) {
                console.error(`No se pudo crear/verificar la base de datos "${dbName}" (${err.code || 'ERROR'}): ${err.message}`);
                throw err;
            }

            console.warn(`MySQL no disponible aún (${err.code}). Reintento ${attempt}/${attempts} en ${delayMs}ms...`);
            await sleep(delayMs);
        } finally {
            if (connection) {
                await new Promise((resolve) => connection.end(() => resolve()));
            }
        }
    }

    throw lastError;
};

// Algunos proveedores (por ejemplo TiDB Cloud) no permiten crear bases de
// datos con el usuario de la aplicación, pero sí usarlas: en ese caso se
// continúa con la base existente en lugar de abortar el arranque.
const IGNORABLE_SETUP_ERRORS = [
    'ER_DBACCESS_DENIED_ERROR',
    'ER_ACCESS_DENIED_ERROR',
    'ER_SPECIFIC_ACCESS_DENIED_ERROR'
];

const initializeDatabase = async () => {
    try {
        await ensureDatabase();
    } catch (err) {
        if (!IGNORABLE_SETUP_ERRORS.includes(err.code || '')) throw err;
        console.warn(`No se pudo crear/verificar la base "${dbName}" (${err.code || 'ERROR'}). Se usará la base existente.`);
    }

    const connection = await getConnectionAsync();
    try {
        const sqlScript = fs.readFileSync(path.join(__dirname, '../db/Db.sql')).toString();

        const toggleForeignKeyChecks = async (value) => {
            try {
                await queryAsync(connection, `SET FOREIGN_KEY_CHECKS = ${value}`);
            } catch (err) {
                // TiDB acepta el esquema pero no aplica claves foráneas.
                console.warn(`SET FOREIGN_KEY_CHECKS = ${value} no soportado (${err.code || err.message}).`);
            }
        };

        await toggleForeignKeyChecks(0);
        try {
            await runScript(connection, sqlScript, ['ER_DUP_KEYNAME', 'ER_DUP_ENTRY', 'ER_FK_DUP_KEY']);
        } finally {
            await toggleForeignKeyChecks(1);
        }

        const tables = await queryAsync(connection, 'SHOW TABLES');
        console.log(`DATABASE CONNECTED! ${tables.length} tablas verificadas/creadas en "${dbName}".`);
    } catch (err) {
        console.error('Error ejecutando Db.sql:', err);
        throw err;
    } finally {
        connection.release();
    }
};

const IGNORABLE_MIGRATION_ERRORS = [
    'ER_DUP_FIELDNAME',
    'ER_CANT_DROP_FIELD_OR_KEY',
    'ER_BAD_FIELD_ERROR',
    'ER_CANT_CREATE_TABLE',
    'ER_DUP_FOREIGNKEY',
    'ER_FK_DUP_KEY',
    'ER_DUP_KEYNAME',
    'ER_NO_SUCH_TABLE',
    'ER_BAD_NULL_ERROR',
    'ER_DUP_ENTRY',
    'ER_TOO_LONG'
];

const MIGRATIONS = [
    "ALTER TABLE users ADD COLUMN cedula VARCHAR(90) NULL UNIQUE",
    "ALTER TABLE users ADD COLUMN username VARCHAR(90) NULL UNIQUE",
    "ALTER TABLE users ADD COLUMN direccion TEXT NULL",
    "ALTER TABLE users ADD COLUMN reset_code VARCHAR(128) NULL",
    "ALTER TABLE users ADD COLUMN reset_code_expires DATETIME NULL",
    "ALTER TABLE users ADD COLUMN reset_code_attempts INT NOT NULL DEFAULT 0",
    // El código se guarda como HMAC-SHA256 (64 caracteres hex).
    "ALTER TABLE users MODIFY COLUMN reset_code VARCHAR(128) NULL",
    // Limpia códigos heredados guardados en claro por versiones anteriores.
    "UPDATE users SET reset_code = NULL, reset_code_expires = NULL, reset_code_attempts = 0 WHERE reset_code IS NOT NULL AND CHAR_LENGTH(reset_code) < 64",
    "ALTER TABLE mascotas ADD COLUMN doctor_nombre VARCHAR(255) NULL",
    "UPDATE mascotas m INNER JOIN doctors d ON m.doctor_id = d.id SET m.doctor_nombre = d.nombre",
    "ALTER TABLE mascotas DROP FOREIGN KEY mascotas_ibfk_2",
    "ALTER TABLE mascotas DROP COLUMN doctor_id",
    "ALTER TABLE citas ADD COLUMN fecha_cita DATE NULL",
    "ALTER TABLE notificaciones ADD COLUMN emisor_id BIGINT NULL",
    "ALTER TABLE notificaciones ADD CONSTRAINT fk_notificaciones_emisor FOREIGN KEY(emisor_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE SET NULL",
    "CREATE INDEX idx_citas_user_created ON citas(user_id, created_at)",
    "CREATE INDEX idx_citas_estado_created ON citas(estado, created_at)",
    "CREATE INDEX idx_notif_user_created ON notificaciones(user_id, created_at)",
    "CREATE INDEX idx_notif_user_leida ON notificaciones(user_id, leida)",
    "CREATE INDEX idx_mascotas_especie ON mascotas(especie)",
    "CREATE INDEX idx_mascotas_doctor_nombre ON mascotas(doctor_nombre)",
    "CREATE INDEX idx_clients_fecha ON clients(fecha)",
    "CREATE FULLTEXT INDEX ft_clients_nombre ON clients(nombre_propietario)",
    "CREATE FULLTEXT INDEX ft_mascotas_nombre ON mascotas(nombre_mascota, raza)",
    // Las imágenes se guardan como data URL base64 en BD (disco efímero en Render Free).
    "ALTER TABLE users MODIFY COLUMN image MEDIUMTEXT NULL",
    "ALTER TABLE services MODIFY COLUMN image MEDIUMTEXT NULL",
    "ALTER TABLE novedades MODIFY COLUMN image MEDIUMTEXT NULL"
];

const runMigrations = async () => {
    const connection = await getConnectionAsync();
    try {
        for (let i = 0; i < MIGRATIONS.length; i++) {
            try {
                await queryAsync(connection, MIGRATIONS[i]);
            } catch (err) {
                if (!IGNORABLE_MIGRATION_ERRORS.includes(err.code)) {
                    console.error(`Error en migración ${i + 1} (${err.code}):`, err.message);
                }
            }
        }
        console.log('Migraciones completadas.');
    } finally {
        connection.release();
    }
};

const ensureAdminUser = async () => {
    const adminEmail = process.env.ADMIN_EMAIL;
    if (!adminEmail) return;
    try {
        const connection = await getConnectionAsync();
        try {
            const users = await queryAsync(connection,
                'SELECT id FROM users WHERE email = ? LIMIT 1', [adminEmail]
            );
            if (users.length === 0) {
                const registrados = await queryAsync(connection,
                    'SELECT id, username, email FROM users'
                );
                console.warn(`ADMIN_EMAIL=${adminEmail}: usuario no encontrado. Registrados: ${JSON.stringify(registrados)}`);
                return;
            }
            await queryAsync(connection, `
                INSERT INTO user_has_roles(id_user, id_rol, created_at, updated_at)
                VALUES(?, 1, NOW(), NOW())
                ON DUPLICATE KEY UPDATE updated_at = NOW()
            `, [users[0].id]);
            console.log(`Rol ADMINISTRADOR verificado para ${adminEmail}.`);
        } finally {
            connection.release();
        }
    } catch (err) {
        console.error('Error al asegurar rol ADMINISTRADOR (continuando):', err.message);
    }
};

module.exports = { pool, dbName, initializeDatabase, ensureDatabase, runMigrations, ensureAdminUser, getConnectionAsync, queryAsync };
