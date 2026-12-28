// The Palantius Forum's shared rules: the categories, the cover art, the limits and the exact text a wallet signs to post.
// Imported by the page (js/forum.js) and by the bot (bot/forum.mjs, copied into its image), so both build the signed
// message byte for byte. No imports, no DOM, no Node: plain data and string functions.

export const CATEGORIES = [
  { id: 'announcements', name: 'Announcements', art: 'sun', team: true, blurb: 'News from the Palantius team. Only the team posts here.' },
  { id: 'profit', name: 'PnL cards', art: 'gate', blurb: 'Show how a position did with a PnL card read from the chain. Losses count too.' },
  { id: 'education', name: 'Strategies and education', art: 'peaks', blurb: 'Bins, shapes, ranges, fees: what you tried and what you learned.' },
  { id: 'alpha', name: 'Pools and alpha', art: 'cypress', blurb: 'Pools worth a look, pairs you want, what you spot on chain.' },
  { id: 'agentic', name: 'Agentic DLMM', art: 'doors', blurb: 'The agent, its four rules, the MCP tools and how it re-places liquidity.' },
  { id: 'builders', name: 'Builders and MCP', art: 'stair', blurb: 'The MCP server, the contracts and what you build on them.' },
  { id: 'lounge', name: 'Lounge', art: 'pillar', blurb: 'Say hello. Everything else about Palantius and Robinhood Chain.' },
];
export const CAT = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));

/** the Palantius art set: thread covers and avatars (img/art/forum/<id>-*.webp) */
export const ARTS = ['sun', 'gate', 'doors', 'cypress', 'pillar', 'colonnade', 'stair', 'peaks'];
export const ART_NAMES = { sun: 'Sun shield', gate: 'The gate', doors: 'Open doors', cypress: 'Cypress way', pillar: 'Fire bowl', colonnade: 'Colonnade', stair: 'The stair', peaks: 'The peaks' };

export const LIMITS = { titleMin: 4, titleMax: 120, bodyMin: 1, bodyMax: 4000, threadGapSec: 600, replyGapSec: 30, perDay: 30 };
/** a PnL card id: the card's page is palantius.app/e/pnl-<id>, its picture palantius.app/e/pnl-<id>.png */
export const CARD_RE = /^[a-z0-9]{10}$/;
export const THREAD_RE = /^[a-z0-9]{8}$/;
export const POST_RE = /^[a-z0-9]{8,10}$/;

// control characters other than tab and newline, and the bidi overrides that can disguise text
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‪-‮⁦-⁩]/;
export const hasBadChars = (s) => BAD_CHARS.test(String(s ?? ''));

/** a title as it is signed and stored: one line, single spaces */
export const normTitle = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** a text as it is signed and stored: \n line ends, no trailing spaces, at most one empty line in a row */
export const normBody = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

/** a PnL card id from an id, a card link (palantius.app/e/pnl-<id>, its .png, or palantius.app/pnl/<id>) or nothing
 *  ('' when none, null when it is not a card) */
export function cardFrom(s) {
  const t = String(s ?? '').trim();
  if (!t) return '';
  const m = /^(?:https?:\/\/)?(?:www\.)?palantius\.app\/(?:e\/pnl-([a-z0-9]{10})(?:\.png)?|pnl\/([a-z0-9]{10}))\/?(?:[?#].*)?$/i.exec(t)
    || /^pnl-([a-z0-9]{10})$/i.exec(t);
  const id = (m ? m[1] || m[2] : t).toLowerCase();
  return CARD_RE.test(id) ? id : null;
}

/**
 * The text a wallet signs for one forum action. action: 'new thread' | 'reply' | 'report'.
 * f = { action, address, issuedAt, category, title, thread, post, bodyHash, cover, card }
 */
export function forumMessage(f) {
  const lines = ['Palantius Forum', '', `Action: ${f.action}`];
  if (f.action === 'new thread') lines.push(`Category: ${f.category}`, `Title: ${f.title}`);
  else lines.push(`Thread: ${f.thread}`);
  if (f.action === 'report') lines.push(`Post: ${f.post}`);
  else {
    lines.push(`Text sha256: ${f.bodyHash}`);
    if (f.action === 'new thread') lines.push(`Cover: ${f.cover || 'none'}`);
    lines.push(`PnL card: ${f.card || 'none'}`);
  }
  lines.push(`Wallet: ${f.address}`, '', 'This signature is free. It sends no transaction and moves no funds.', `Issued at: ${f.issuedAt}`);
  return lines.join('\n');
}

/** the avatar art of a wallet: the same scene every time */
export const avatarOf = (address) => ARTS[parseInt(String(address || '0x0').slice(-6), 16) % ARTS.length] || 'sun';
