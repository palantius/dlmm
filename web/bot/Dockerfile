# Built from web/ (docker build -f bot/Dockerfile .): the bot runs from /app/bot and imports ../js/dlmm, ../js/tokens.js and
# ../data/deployments.json, the same files the site serves (the agent, bot/agent.mjs, plans with ../js/dlmm/agent.js,
# which COPY js/dlmm/ below brings in); the PnL cards (pnl-card.mjs, card.mjs) use ../img/tok (the site's
# token logos) and bot/assets/fonts. /app/package.json is the root one ("type": "module"), so
# those .js files load as ES modules.
FROM node:22-alpine
WORKDIR /app/bot
COPY bot/package.json bot/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY package.json /app/package.json
COPY js/dlmm/ /app/js/dlmm/
COPY js/tokens.js /app/js/tokens.js
COPY js/forum-msg.js /app/js/forum-msg.js
COPY data/deployments.json data/price-paths.json /app/data/
COPY img/tok/ /app/img/tok/
COPY bot/*.mjs bot/commands.json ./
COPY bot/assets ./assets
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "bot.mjs"]
