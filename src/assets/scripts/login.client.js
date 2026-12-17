// @ts-check
// The first-run page: sends the pasted token to the local server, which checks it and saves it to .env.

const key = new URLSearchParams(location.search).get('key') ?? '';
/** @type {(id: string) => any} */
const $ = id => document.getElementById(id);

$('show').addEventListener('click', () => {
    const shown = $('token').type === 'text';
    $('token').type = shown ? 'password' : 'text';
    $('show').textContent = shown ? 'Show' : 'Hide';
    $('show').setAttribute('aria-pressed', String(!shown));
});

$('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const token = $('token').value.trim();
    if (!token) return fail('Paste your token first.');

    $('submit').disabled = true;
    $('submit').textContent = 'Checking…';
    fail('');

    try {
        const res = await fetch('/api/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Key': key },
            body: JSON.stringify({ token }),
        });
        const data = await res.json().catch(() => ({}));
        // 409: a token got saved meanwhile (another tab), so the app is ready anyway
        if (res.ok || res.status === 409) return location.reload();
        fail(data.error ?? `Something went wrong (${res.status}).`);
    } catch {
        fail('Lost connection to the cleaner. Is its window still open?');
    }

    $('submit').disabled = false;
    $('submit').textContent = 'Save and continue';
});

/** @param {string} message */
function fail(message) {
    $('login-error').textContent = message;
    $('token').setAttribute('aria-invalid', String(Boolean(message)));
    if (message) $('token').focus();
}
