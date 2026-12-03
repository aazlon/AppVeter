const ICON_VISIBLE = 'fa-eye';
const ICON_HIDDEN = 'fa-eye-slash';

function syncToggle(button, input) {
    const isVisible = input.type === 'text';
    const label = isVisible ? 'Ocultar contraseña' : 'Mostrar contraseña';

    button.setAttribute('aria-pressed', String(isVisible));
    button.setAttribute('aria-label', label);
    button.title = label;

    const icon = button.querySelector('i');
    if (icon) {
        icon.classList.toggle(ICON_VISIBLE, isVisible);
        icon.classList.toggle(ICON_HIDDEN, !isVisible);
    }
}

export function initPasswordToggles(root = document) {
    root.querySelectorAll('.password-toggle').forEach((button) => {
        if (button.dataset.toggleReady === 'true') return;

        const input = button.dataset.target
            ? document.querySelector(button.dataset.target)
            : button.parentElement.querySelector('input');

        if (!input || (input.type !== 'password' && input.type !== 'text')) return;

        button.dataset.toggleReady = 'true';
        syncToggle(button, input);

        button.addEventListener('click', () => {
            const isVisible = input.type === 'password';
            input.type = isVisible ? 'text' : 'password';
            syncToggle(button, input);
            input.focus({ preventScroll: true });
        });
    });
}
