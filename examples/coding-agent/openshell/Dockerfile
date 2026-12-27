FROM node:24-alpine
RUN apk add --no-cache bash curl && adduser -D agent && mkdir /sandbox && chown agent /sandbox
USER agent
WORKDIR /sandbox
