// Sign-in page for the dashboard on the home network.

const form = document.getElementById('login');
const errorEl = document.getElementById('error');
const note = document.getElementById('note');
const button = form.querySelector('button');

function showError(text) {
  errorEl.textContent = text;
  errorEl.hidden = !text;
}

async function init() {
  try {
    const s = await (await fetch('/api/login-status')).json();
    if (s.signedIn) return location.replace('/' + location.hash);
    if (!s.configured) {
      note.textContent = 'No dashboard password has been set yet. Set one on the Pi first (see UNDO.md on the PC, "Phone and PC access").';
      button.disabled = true;
    }
  } catch {
    /* the form still works */
  }
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  button.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: form.password.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return location.replace('/' + location.hash);
    if (body.reason === 'locked') {
      const min = Math.max(1, Math.ceil((body.retryAfterSec ?? 900) / 60));
      showError(`Too many wrong tries. Try again in ${min} minute${min === 1 ? '' : 's'}.`);
    } else if (body.reason === 'not-set') {
      showError('No dashboard password has been set yet.');
    } else {
      showError('That password is not right.');
    }
    form.password.select();
  } catch {
    showError("Couldn't reach Home Net Watch. Are you on the home Wi-Fi?");
  } finally {
    button.disabled = false;
  }
});

init();
