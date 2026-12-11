import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createCredentials, saveCredentials, validPassword, validUsername } from './auth.mjs';

function readPassword(prompt) {
  return new Promise((answer, reject) => {
    process.stdout.write(prompt);
    const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const input = createInterface({ input: process.stdin, output: muted, terminal: true, historySize: 0 });
    input.once('line', (value) => {
      answer(value);
      input.close();
    });
    input.once('SIGINT', () => input.close());
    input.once('close', () => {
      process.stdout.write('\n');
      reject(new Error('Password entry cancelled.'));
    });
  });
}

async function main() {
  const [file, username = 'admin', ...extra] = process.argv.slice(2);
  if (!file || extra.length || !validUsername(username)) {
    throw new Error('Usage: node admin/set-password.mjs <credential-file> [username]');
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Run this command in an interactive terminal to enter the password privately.');
  }

  const password = await readPassword('Admin password (12–256 bytes): ');
  if (!validPassword(password)) throw new Error('Use a password that is 12–256 UTF-8 bytes long.');
  if (await readPassword('Confirm password: ') !== password) throw new Error('Passwords do not match.');

  const credentials = await createCredentials(username, password);
  await saveCredentials(file, credentials);
  process.stdout.write(`Admin credentials saved for ${username}.\n`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
