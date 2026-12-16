# composer-relay: the sign-in adapter for signing in from your own browser.
#   podman build -t composer-relay .
#   podman run --network host composer-relay      # listens on 127.0.0.1:8791 only

FROM docker.io/library/rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
RUN cargo build --release --locked

FROM docker.io/library/debian:bookworm-slim
RUN useradd --system --uid 10003 relay
COPY --from=build /src/target/release/composer-relay /usr/local/bin/composer-relay
USER relay
ENV COMPOSER_RELAY_ADDR=127.0.0.1:8791
ENTRYPOINT ["/usr/local/bin/composer-relay"]
