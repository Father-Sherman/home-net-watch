// Reads a password on stdin and prints its scrypt hash (used by set-dashboard-password.sh).
import { hashPassword } from '../../src/auth';

let pw = '';
for await (const chunk of process.stdin) pw += chunk;
pw = pw.replace(/\r?\n$/, '');
if (pw.length < 12) {
  console.error('The password must be at least 12 characters. A short phrase of a few words works well.');
  process.exit(1);
}
process.stdout.write(await hashPassword(pw));
