# Obraz pro Azure Container Apps Job. Verze obrazu musí odpovídat verzi playwright v package.json.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY update.mjs run.mjs ./
CMD ["node", "run.mjs"]
