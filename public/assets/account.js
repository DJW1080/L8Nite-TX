import { transmitRequest } from './transmit-api.js';
import { withStatusPaused } from './transmit.js?v=skip-receipts';

const openButton = document.querySelector('[data-open-password]');
const dialog = document.querySelector('[data-password-dialog]');
const form = document.querySelector('[data-password-form]');
const cancel = document.querySelector('[data-cancel-password]');
const save = document.querySelector('[data-save-password]');
const errorMessage = document.querySelector('[data-password-error]');
const feedback = document.querySelector('[data-password-feedback]');

let saving = false;

function showError(message = '') {
  errorMessage.textContent = message;
  errorMessage.hidden = !message;
}

function setSaving(value) {
  saving = value;
  cancel.disabled = value;
  save.disabled = value;
  save.textContent = value ? 'Saving…' : 'Save password';
  for (const input of form.querySelectorAll('input')) input.disabled = value;
}

openButton.addEventListener('click', () => {
  feedback.textContent = '';
  dialog.showModal();
});
cancel.addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', (event) => {
  if (saving) event.preventDefault();
});
dialog.addEventListener('close', () => {
  form.reset();
  showError();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving) return;
  const passwords = Object.fromEntries(new FormData(form));
  if (passwords.newPassword !== passwords.confirmPassword) {
    showError('The new passwords do not match.');
    form.elements.confirmPassword.focus();
    return;
  }

  showError();
  setSaving(true);
  try {
    const result = await withStatusPaused(() => transmitRequest('account/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(passwords),
    }));
    dialog.close();
    feedback.textContent = result.message || 'Password changed.';
  } catch (error) {
    showError(error.message);
  } finally {
    setSaving(false);
  }
});
