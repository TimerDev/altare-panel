FROM node:20-alpine

WORKDIR /app

# 时区 + su-exec（用于降权运行）
# su-exec 是 alpine 上的轻量版 gosu，比 su/sudo 更适合容器
RUN apk add --no-cache tzdata su-exec \
    && cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone

COPY app.js ./app.js
COPY panelauth.js ./panelauth.js
COPY credstore.js ./credstore.js
COPY loginpage.js ./loginpage.js
COPY package.json ./package.json
COPY entrypoint.sh ./entrypoint.sh

RUN chmod +x ./entrypoint.sh \
    && mkdir -p /app/data \
    && chown -R node:node /app

ENV PORT=8899
ENV DATA_DIR=/app/data
ENV NODE_ENV=production

EXPOSE 8899

HEALTHCHECK --interval=60s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:8899/login',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

# 以 root 启动 entrypoint，内部再降权到 node
# （绑定挂载的 ./data 属 root，需要先 chown）
ENTRYPOINT ["./entrypoint.sh"]
