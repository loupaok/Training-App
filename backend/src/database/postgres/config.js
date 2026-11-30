import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

export const postgresConfig = {
  host: process.env.POSTGRES_HOST || 'localhost',
  port: Number(process.env.POSTGRES_PORT || 5432),
  user: process.env.POSTGRES_USER || 'postgres',
  password: process.env.POSTGRES_PASSWORD || undefined,
  database: process.env.POSTGRES_DB || 'coach_management_pg',
};

// The application currently uses numeric ids. pg returns int8 as strings by
// default; parsing is safe here while ids remain within JavaScript's safe range.
pg.types.setTypeParser(20, (value) => Number(value));

export function createPostgresPool(overrides = {}) {
  return new pg.Pool({
    ...postgresConfig,
    ...overrides,
    max: Number(process.env.POSTGRES_POOL_SIZE || 10),
  });
}
