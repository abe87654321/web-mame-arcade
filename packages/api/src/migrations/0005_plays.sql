-- What each signed-in player played, for the lobby's scoreboards (T59). Mirror
-- of docs/contracts/db-schema.sql. The browser reports these rows, so `score`
-- is NOT verified: it never enters `scores`, which only the verifier writes.
CREATE TABLE plays (
  id         uuid PRIMARY KEY,
  user_id    bigint NOT NULL REFERENCES users(id),
  game_id    int NOT NULL REFERENCES games(id),
  mode       text NOT NULL CHECK (mode IN ('solo','online','stream')),
  score      bigint,
  started_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX plays_user ON plays (user_id, game_id);
CREATE INDEX plays_board ON plays (game_id, score DESC);
