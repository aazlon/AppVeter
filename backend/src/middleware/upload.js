const multer = require('multer');
const path = require('path');
const sharp = require('sharp');


const ALLOWED_MIMETYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const EXTENSION_BY_MIME = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/gif': '.gif'
};
const ALLOWED_EXTENSIONS = Object.values(EXTENSION_BY_MIME);
const MAX_SIZE = Number(process.env.UPLOAD_MAX_BYTES) || 5 * 1024 * 1024;

// Límites del decodificador: evita "bombas de descompresión" (un PNG de pocos
// KB que se expande a gigapíxeles y agota la memoria del proceso).
const MAX_DIMENSION = Number(process.env.UPLOAD_MAX_DIMENSION) || 1600;
const MAX_INPUT_PIXELS = Number(process.env.UPLOAD_MAX_PIXELS) || 50_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Firma real del archivo (magic bytes). El Content-Type que envía el cliente y
// la extensión se pueden falsear; esto lee el contenido.
const SIGNATURES = [
    {
        format: 'jpeg',
        mime: 'image/jpeg',
        test: (buffer) => buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
    },
    {
        format: 'png',
        mime: 'image/png',
        test: (buffer) => buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)
    },
    {
        format: 'gif',
        mime: 'image/gif',
        test: (buffer) => buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))
    },
    {
        format: 'webp',
        mime: 'image/webp',
        test: (buffer) => buffer.length >= 12
            && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
            && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    }
];

function createUpload() {
    return multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: MAX_SIZE, files: 1 },
        fileFilter: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase();
            if (!ALLOWED_MIMETYPES.includes(file.mimetype) || !ALLOWED_EXTENSIONS.includes(ext)) {
                const err = new Error('Tipo de archivo no permitido. Solo se admiten imágenes (jpg, png, webp, gif).');
                err.status = 400;
                return cb(err);
            }
            cb(null, true);
        }
    });
}

function badImageError(message) {
    const err = new Error(message);
    err.status = 400;
    return err;
}

function detectImageFormat(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    return SIGNATURES.find((signature) => signature.test(buffer)) || null;
}

// Se vuelve a codificar la imagen con sharp: además de descartar el contenido
// que no sea imagen válida, elimina EXIF (que puede llevar GPS, modelo de
// cámara, etc.), cualquier dato añadido tras el final del archivo y reduce el
// tamaño que se guarda en la base de datos.
async function reencodeImage(buffer, format) {
    const pipeline = sharp(buffer, {
        animated: format === 'gif',
        failOn: 'error',
        limitInputPixels: MAX_INPUT_PIXELS
    })
        .rotate()
        .resize({
            width: MAX_DIMENSION,
            height: MAX_DIMENSION,
            fit: 'inside',
            withoutEnlargement: true
        });

    switch (format) {
        case 'jpeg':
            return { mime: 'image/jpeg', buffer: await pipeline.jpeg({ quality: 82, mozjpeg: true }).toBuffer() };
        case 'png':
            return { mime: 'image/png', buffer: await pipeline.png({ compressionLevel: 9 }).toBuffer() };
        case 'webp':
            return { mime: 'image/webp', buffer: await pipeline.webp({ quality: 82 }).toBuffer() };
        case 'gif':
            return { mime: 'image/gif', buffer: await pipeline.gif().toBuffer() };
        default:
            throw badImageError('Formato de imagen no soportado.');
    }
}

async function imageToDataUrl(file) {
    if (!file || !file.buffer) return null;

    const detected = detectImageFormat(file.buffer);
    if (!detected) {
        throw badImageError('El archivo no es una imagen válida (jpg, png, webp o gif).');
    }
    if (file.mimetype !== detected.mime) {
        throw badImageError('El contenido del archivo no coincide con el tipo declarado.');
    }

    let reencoded;
    try {
        reencoded = await reencodeImage(file.buffer, detected.format);
    } catch (err) {
        if (err && err.status === 400) throw err;
        throw badImageError('La imagen no se pudo procesar. Verifica que no esté dañada.');
    }

    return `data:${reencoded.mime};base64,${reencoded.buffer.toString('base64')}`;
}

module.exports = {
    createUpload,
    imageToDataUrl,
    detectImageFormat,
    ALLOWED_MIMETYPES,
    ALLOWED_EXTENSIONS,
    MAX_SIZE,
    MAX_DIMENSION,
    MAX_INPUT_PIXELS
};
