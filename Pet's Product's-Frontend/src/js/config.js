

window.__APP_CONFIG__ = {

    API_URL: (function () {
        const hosts = ['localhost', '127.0.0.1', '[::1]'];
        const isLocal = typeof location !== 'undefined' &&
            (hosts.includes(location.hostname) || location.protocol === 'file:');
        if (!isLocal) return 'https://pets-products-backend.onrender.com/api';

        // El API local debe usar el mismo host que la página. La cookie de
        // sesión (httpOnly) se emite para el host del API y SameSite considera
        // `localhost` y `127.0.0.1` sitios distintos: si la página se sirve en
        // 127.0.0.1 y el API en localhost, la cookie no viaja, la primera
        // petición autenticada responde 401 y el frontend cierra la sesión
        // sola justo después de iniciarla.
        const host = (typeof location !== 'undefined' && location.hostname) || 'localhost';
        const apiHost = host.startsWith('[') || !host.includes(':') ? host : `[${host}]`;
        return `http://${apiHost}:3000/api`;
    })(),


    APP_NAME: "Pet's Product's",


    VERSION: '1.1.0'
};


if (!window.__APPVETER_API__) {
    window.__APPVETER_API__ = window.__APP_CONFIG__.API_URL;
}