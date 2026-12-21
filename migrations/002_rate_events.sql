create table if not exists rate_events (
  id text primary key,
  bucket text not null,
  at bigint not null
);

create index if not exists rate_events_bucket_at_idx on rate_events (bucket, at);
