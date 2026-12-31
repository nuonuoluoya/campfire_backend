-- 既有 MySQL 或 MariaDB 库的增量升级。原有记录在下次成功替换时归档。
CREATE TABLE IF NOT EXISTS journey_save_history (
  owner_key CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  game_id VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  step_no INT UNSIGNED NOT NULL,
  checked_count INT UNSIGNED NOT NULL,
  total_count INT UNSIGNED NOT NULL,
  updated_ms BIGINT UNSIGNED NOT NULL,
  rev INT UNSIGNED NOT NULL,
  payload MEDIUMTEXT NOT NULL,
  PRIMARY KEY (owner_key, game_id, rev)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
