# Helpdesk, hosted. The build context is what deploy.sh stages: the built example (`dist/`, which
# bundles the gateway, the vendor's MCP server and everything they import) and `serve.mjs`. Nothing
# is installed: the image is Node and those files.
FROM node:24-slim
WORKDIR /app
COPY dist ./dist
COPY serve.mjs ./serve.mjs
USER node
ENV NODE_ENV=production PORT=8080
CMD ["node", "serve.mjs", "dist"]
