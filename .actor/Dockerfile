FROM apify/actor-node:24

WORKDIR /usr/src/app

COPY package*.json ./
COPY scripts/verify-sdk-parser-compat.cjs ./scripts/
RUN npm ci --include=dev

COPY . ./
RUN npm run build && npm prune --omit=dev && node scripts/verify-sdk-parser-compat.cjs --check

CMD ["npm", "start"]
