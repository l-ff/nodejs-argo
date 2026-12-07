FROM node:alpine3.22

WORKDIR /app

# 先安装系统依赖
RUN apk update && apk upgrade && \
    apk add --no-cache openssl curl gcompat iproute2 coreutils bash unzip wget

# 复制依赖配置并安装
COPY package*.json ./
RUN npm install

# 复制项目代码
COPY . .

EXPOSE 3000/tcp

# 默认文件夹名称
ENV FILE_PATH=.npm

# 启动时创建目录
CMD ["sh", "-c", "mkdir -p \"$FILE_PATH\" && exec node index.js"]
