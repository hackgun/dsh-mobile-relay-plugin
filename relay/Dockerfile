# syntax=docker/dockerfile:1
# Relay container for dsh-mobile-relay-plugin.
#   docker build -t dsh-mobile-relay ./relay
#   docker run -d --name dsh-relay --restart unless-stopped \
#     -p 127.0.0.1:8899:8899 -p 127.0.0.1:18081:18081 \
#     -e RELAY_TOKEN=<at least 16 characters> \
#     dsh-mobile-relay
FROM node:22-alpine

WORKDIR /app
COPY server.js ./

# 8899: the PC plugin's outbound WebSocket tunnel (fronted by nginx at /tunnel).
# 18081: the app surface nginx proxies to.
ENV RELAY_WS_PORT=8899 \
    RELAY_APP_PORT=18081 \
    RELAY_DEFAULT_HOST=default

EXPOSE 8899 18081
CMD ["node", "server.js"]
