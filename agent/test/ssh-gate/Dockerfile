# A host for the SSH gate test: sshd, nftables and the agent built from source.
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -o /out/robin-agent .

FROM alpine:3.24 AS client
RUN apk add --no-cache netcat-openbsd
CMD ["sleep", "infinity"]

FROM alpine:3.24 AS target
RUN apk add --no-cache openssh-server nftables iproute2 netcat-openbsd \
 && ssh-keygen -A \
 && printf 'LoginGraceTime 0\nPasswordAuthentication no\n' >> /etc/ssh/sshd_config \
 && mkdir -p /var/lib/robin-agent
COPY --from=build /out/robin-agent /usr/local/bin/robin-agent
# The test starts and stops the agent itself.
CMD ["sh", "-c", "/usr/sbin/sshd && exec sleep infinity"]
