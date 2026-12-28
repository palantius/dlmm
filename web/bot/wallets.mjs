// Bot wallets. Every Telegram user gets one Robinhood Chain wallet whose key is derived from the bot's master key and
// the user's Telegram id: HMAC-SHA256(master, "palantius-bot/wallet/v1/<id>/<n>"), the first n that gives a valid
// secp256k1 key. Nothing about a key is stored, so losing the data volume loses no wallet; losing BOT_MASTER_KEY loses
// all of them, and leaking it leaks all of them. Keep the master key only in the host's secret store and one
// offline backup.
import { createHmac } from 'node:crypto';

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export function checkMaster(master) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(master || '')) throw new Error('BOT_MASTER_KEY must be 32 bytes of hex (0x + 64 characters).');
  return master.toLowerCase();
}

/** the private key of a Telegram user's bot wallet */
export function keyFor(master, userId) {
  if (!/^\d{1,20}$/.test(String(userId))) throw new Error('bad user id');
  const secret = Buffer.from(master.slice(2), 'hex');
  for (let n = 0; n < 16; n++) {
    const h = createHmac('sha256', secret).update(`palantius-bot/wallet/v1/${userId}/${n}`).digest('hex');
    const k = BigInt('0x' + h);
    if (k > 0n && k < N) return '0x' + h;
  }
  throw new Error('no valid key'); // never: the chance is about 2^-128 per try
}
