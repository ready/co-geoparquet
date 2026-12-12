FROM debian:bookworm-slim

COPY --chmod=0755 co-geoparquet /usr/local/bin/co-geoparquet
COPY LICENSE /usr/share/doc/co-geoparquet/copyright

WORKDIR /data
ENTRYPOINT ["/usr/local/bin/co-geoparquet"]
