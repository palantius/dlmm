// The Palantius bot (@palantius_bot) as the landing's Telegram section draws it (js/tg.js renders, css/tg.css draws).
// Every string here follows the bot's own wording (bot/bot.mjs; the function each one comes from is named), in the
// bot's Telegram HTML, with sample values filled in: a short sample wallet and pair address, ETH at 1,454.86 USDG in an
// ETH / USDG pool at bin step 10, gas at 0.02 gwei, the safety cap at 1 ETH. When the bot's wording changes, change it
// here too.
// <a> tags carry no href here: in the frames they are only coloured like Telegram links.

export const BOT = { name: 'Palantius', status: 'bot' };

// keys: rows of inline buttons. A string is a callback button; { t, url: true } is a link button (Telegram marks
// those with a small arrow).

/** /start: the opening clip as a looping GIF, the welcome as its caption, the menu under it (viewStart, MENU) */
export const START = [
  { from: 'me', text: '/start' },
  {
    from: 'bot', media: 'video',
    text: `<b>Palantius</b>
Liquidity in bins on Robinhood Chain. Swap, add liquidity in your own shape, and watch your range from this chat.

<b>Your wallet</b> · Robinhood Chain
<code>0x3f1c…a9e2</code>
Balance: 0.13 ETH

To deposit, send ETH or tokens on Robinhood Chain (chain id 4663) to this address. Gas is paid in ETH.

This bot holds the key to the wallet. /export shows it. For now one swap or deposit is capped at 1 ETH.`,
    keys: [['Swap', 'Add liquidity', 'Remove'], ['Pools', 'Positions', 'Wallet'], ['Create a pool', 'Alerts', 'Help']],
  },
];

/** /pool ETH/USDG: the pool card (poolCard), then a typed /add: its review (addReview), Confirm, the deposit (run),
 *  and later a range alert (alertText) */
export const POOL = {
  ask: { from: 'me', text: '/pool ETH/USDG' },
  card: {
    from: 'bot',
    text: `<b>ETH / USDG</b> · bin step 10
Price: <b>1,454.86</b> USDG per ETH
Fee now: 0.1% (base 0.1%; 5% of each fee goes to the protocol)
Liquidity: 4,728.79 USDG (about 3.2503 ETH)
Holds 1.6203 ETH + 2,371.48 USDG

Bins near the price, 0.10% apart:
<code>▁▂▃▄▅▆▆▇██[█]██▇▆▆▅▄▃▂▁</code>
USDG on the left, ETH on the right, [ ] is the bin at the price.
1,440.39 to 1,469.47 USDG per ETH

<code>0x7d2a…41c9</code>
<a>Pool page</a> · <a>Explorer</a>`,
    keys: [['Swap', 'Add liquidity', 'Remove'], [{ t: 'Pool page', url: true }, 'Refresh']],
  },
  add: { from: 'me', text: '/add ETH/USDG 0.02 ETH 29.1 USDG curve 10' },
  review: {
    from: 'bot',
    text: `<b>Add liquidity to ETH / USDG</b> · bin step 10
Deposit: <b>0.02 ETH + 29.1 USDG</b>
Shape: <b>Curve</b>, 10 bins each side
Range: <b>1,440.39 to 1,469.47</b> USDG per ETH
Bins: <b>21</b>
Price now: 1,454.86 USDG per ETH
Slippage: 0.5%. The deposit fails rather than land more than 5 bins from this price.
Gas: about 0.000045 ETH, with a first transaction that approves exactly these amounts
Worth about 0.04 ETH (cap 1 ETH).

Wallet: 0.13 ETH · 120 USDG

This confirmation expires in 2 minutes.`,
    keys: [['Confirm deposit', 'Cancel'], ['Back']],
  },
  confirm: 'Confirm deposit',
  working: { from: 'bot', text: 'Adding liquidity…' },
  done: {
    from: 'bot',
    text: `<b>Added liquidity to ETH / USDG</b>
0.02 ETH + 29.1 USDG in 21 bins, from 1,440.39 to 1,469.47 USDG per ETH. Anything the bins did not take came back to the wallet.
<a>View on the explorer</a>`,
    keys: [['Positions', 'Pool card'], ['Menu']],
  },
  alert: {
    from: 'bot',
    text: `<b>ETH / USDG left your range.</b>
The price is 1,434.64 USDG per ETH, below your range of 1,440.39 to 1,469.47. This liquidity earns no fees until the price comes back.
Checked 2026-12-12 09:40 UTC.`,
    keys: [['Positions', 'Pool card']],
  },
};
