// The Palantius Forum's first threads, written by the team and pinned: created once, on the forum's first start
// (forum.mjs). Plain text: blank lines split paragraphs, "- " starts a list item, links to palantius.app open as links.
// where PnL cards are made: change it here if the PnL page moves
const PNL = 'palantius.app/pnl';

export const SEED = [
  {
    cat: 'announcements',
    cover: 'sun',
    title: 'Welcome to the Palantius Forum',
    body: `This is the place to share what you see on Robinhood Chain: pools worth a look, how you shape your bins, what the agent did for you, and how your positions did, with PnL cards read straight from the chain.

Everything here is signed by a wallet. Posting is one free signature: it sends no transaction and moves no funds. Your badges come from the chain too: Holder, Top 50 and Tester.

Start with the disclaimer and the rules, then say hello in the Lounge. Questions about bins and shapes go to Strategies and education, the agent to Agentic DLMM, code and the MCP server to Builders.`,
  },
  {
    cat: 'announcements',
    cover: 'doors',
    locked: true,
    title: 'Read first: disclaimer',
    body: `Posts on this forum are written by community members, not by Palantius. A post, a reply or a PnL card is one person's view of their own positions.

Nothing here is financial advice, and nobody here can promise you a return. A PnL card shows how a position did up to the block it was read at. It says nothing about what comes next, and losses get cards too.

Check every contract address on palantius.app/verify before you approve or sign anything. A link in a post can lead anywhere: read the address bar.

Never share a private key or a seed phrase. Not in a post, not in a DM, not with anyone who says they are support. Palantius never DMs first.

Liquidity in a DLMM pool can end up worth less than holding the two tokens: price moves convert one token into the other, and a range away from the price earns nothing. Use amounts you can afford to lose.

Posting is a free wallet signature. It sends no transaction and moves no funds.`,
  },
  {
    cat: 'announcements',
    cover: 'colonnade',
    locked: true,
    title: 'Forum rules',
    body: `Keep it useful, keep it honest. Seven rules:

- Be kind. Argue with ideas, not with people. No harassment, hate or threats.
- No scams and no shilling: no giveaways, no airdrop claims, no "DM me", no referral spam, no other coins pushed into threads.
- Share proof, not promises. Show a result with a PnL card from ${PNL}: it is read from the chain, a screenshot is not.
- No financial advice and no price calls. Say what you did and why; do not tell others what to buy or sell.
- Links: palantius.app, x.com, github.com, the Robinhood Chain explorer and t.me/palantius_bot open as links. Every other address shows as plain text.
- One wallet, one voice. Do not post from many wallets to look like many people.
- Stay on topic in each category. Everything else goes to the Lounge.

Limits per wallet: one new thread every 10 minutes, one reply every 30 seconds, 30 posts a UTC day. Three reports from different wallets hide a post until a moderator looks at it. Moderators hide, lock or remove posts that break these rules.`,
  },
  {
    cat: 'announcements',
    cover: 'stair',
    title: 'How to create a post',
    body: `- Connect a wallet with the button at the top: MetaMask, Rabby or any browser wallet. The wallet needs to have been used on Robinhood Chain: it holds ETH or $PALANTIUS, or it has sent a transaction there. That keeps throwaway spam wallets out.
- Press New post and pick a category. Announcements are for the Palantius team; every other category is open.
- Write a title, 4 to 120 characters, and your text, up to 4,000 characters. Plain text: line breaks stay, and links to palantius.app, x.com, github.com and the explorer open as links.
- Pick a cover from the Palantius art set if you like. There are no image uploads.
- Add a PnL card if you want to show a position: make one at ${PNL} and paste its link, palantius.app/e/pnl-... The card shows under your post, read from the chain.
- Press Sign and post. Your wallet asks for one signature. It is free: it sends no transaction and moves no funds. The signature is how everyone knows the post is yours.

Replies work the same way, one signature each. Your badges come from the chain: Holder for any $PALANTIUS, Top 50 for the 50 largest holders, Tester for the top 50 holders who registered for the first six hours of Agentic DLMM.`,
  },
  {
    cat: 'education',
    cover: 'peaks',
    title: 'Education: DLMM in five minutes',
    body: `A DLMM pool splits the price into bins. Each bin holds liquidity at one exact price.

The active bin. Only one bin trades at a time: the bin at the current price. A swap inside it pays no price impact. When a swap empties it, trading moves on to the next bin and the price takes one step.

Bin step. The bin step is the gap from one bin to the next, in basis points: bin step 10 means each bin is 0.1% from its neighbour. Small steps suit calm pairs, wide steps suit pairs that move a lot.

Shapes. You choose how your liquidity spreads over your bins:
- Spot: the same amount in every bin of your range. The plain default.
- Curve: most of it near the active bin, less toward the edges. More of it trades while the price stays close.
- Bid-Ask: most of it at the edges. It buys as the price falls into your range and sells as it rises.

Fees. Every swap pays a base fee plus a variable fee that rises when the price moves fast and falls back when it calms down. The liquidity in the bins a swap crosses earns its fee.

Out of range earns nothing. If the price leaves your range, your liquidity stops trading until the price comes back or you move it. Agentic DLMM can re-place it for you, inside rules you set: palantius.app/agentic.

Price moves convert one token into the other. As the price crosses your bins, they change from one token to the other: once the price is above your whole range you hold only the quote token, once it is below it only the base token. That is why a position can end up worth less, or more, than just holding.

More in the docs: palantius.app/docs. Questions welcome below.`,
  },
  {
    cat: 'profit',
    cover: 'gate',
    title: 'How to share a PnL card',
    body: `A PnL card shows how one Palantius position did, read from the chain, with the block it was read at.

- Open ${PNL} and connect the wallet that holds the position, or paste a wallet address: positions are public on chain.
- Pick the position. The card shows the pool, what went in, what came out plus what the position holds now, and the result.
- Pick a background from the Palantius art set.
- Share it: post it on X with its link and X shows the card, download the picture, or post it here in PnL cards by pasting the card's link (palantius.app/e/pnl-...) into a new thread or a reply.

Every card states its block, so anyone can check the numbers on the explorer. A card shows the past, not what comes next, and losses get cards too.`,
  },
];
