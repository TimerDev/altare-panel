FROM node:20-alpine

WORKDIR /app

# 时区设为北京时间（仅影响日志显示，日上限判断用服务端 UTC）
RUN apk add --no-cache tzdata \
    && cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone

COPY app.js ./app.js
COPY panelauth.js ./panelauth.js
COPY credstore.js ./credstore.js
COPY loginpage.js ./loginpage.js
COPY package.json ./package.json

# 非 root 运行
RUN mkdir -p /app/data && chown -R node:node /app
USER node

ENV PORT=8899
ENV DATA_DIR=/app/data
ENV NODE_ENV=production

EXPOSE 8899

HEALTHCHECK --interval=60s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:8899/login',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "app.js"]
