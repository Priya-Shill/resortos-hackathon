# Redpanda topics

The local single-node Redpanda broker provides a Kafka-compatible event stream.
Containers on the Compose network connect to `redpanda:9092`; the host endpoint
is bound to `127.0.0.1:19092`.

When PostgreSQL CDC is added, Debezium will name row-change topics using
`<topic-prefix>.<schema>.<table>`, for example
`resortos.public.spending_limits` and
`resortos.public.reward_redemptions`. These are planned names only; no topics
are created in this stage.
