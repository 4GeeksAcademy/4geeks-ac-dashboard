FROM node:20-alpine
# Campaign Studio renders designs with headless Chromium and encodes video with ffmpeg.
RUN apk add --no-cache chromium ffmpeg font-noto font-noto-emoji ttf-dejavu \
  && fc-cache -f >/dev/null 2>&1 || true
ENV CHROMIUM_PATH=/usr/bin/chromium-browser
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
ENV PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
