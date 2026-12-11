import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import pg from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(__dirname, "../.env") });

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const r = await pool.query(`
  DELETE FROM attendance
  WHERE date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date
    AND (
      COALESCE(remarks, '') ILIKE '%Face attendance%'
      OR COALESCE(eod_remarks, '') ILIKE '%Face attendance%'
    )
  RETURNING id, employee_id, check_in_time, check_out_time
`);

console.log("cleared", r.rowCount, "face attendance rows for today");
console.log(r.rows);
await pool.end();
