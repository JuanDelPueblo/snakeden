/** `bun:sqlite` for the demo: the same SQLite, compiled to JavaScript, with a database in memory. */
import openSql, { type BindParams, type Database as Sql } from "sql.js";

let sql: Awaited<ReturnType<typeof openSql>> | undefined;
/** Has to be done before the first database. */
export async function loadSqlite(): Promise<void> {
  sql ??= await openSql();
}

type Value = string | number | null;
type Parameters = Value[] | [Value[]] | [Record<string, Value>];

export class Database {
  private readonly sql: Sql;
  private depth = 0;

  constructor(..._: unknown[]) {
    this.sql = new sql!.Database();
  }

  run(text: string, ...parameters: Parameters) {
    if (parameters.length === 0) this.sql.exec(text);
    else this.sql.run(text, named(parameters));
    return this.result();
  }

  query(text: string) {
    const read = (parameters: Parameters, most: number) => {
      const statement = this.sql.prepare(text, named(parameters));
      const rows: unknown[] = [];
      while (rows.length < most && statement.step()) {
        rows.push(statement.getAsObject());
      }
      statement.free();
      return rows;
    };
    return {
      all: (...parameters: Parameters) => read(parameters, Infinity),
      get: (...parameters: Parameters) => read(parameters, 1)[0] ?? null,
      run: (...parameters: Parameters) => {
        this.sql.run(text, named(parameters));
        return this.result();
      },
    };
  }

  /** One inside of another is a part of it. */
  transaction<Args extends unknown[], Result>(work: (...args: Args) => Result) {
    return (...args: Args): Result => {
      const name = `part_${this.depth}`;
      this.sql.run(`SAVEPOINT ${name}`);
      this.depth += 1;
      try {
        return work(...args);
      } catch (error) {
        this.sql.run(`ROLLBACK TO ${name}`);
        throw error;
      } finally {
        this.depth -= 1;
        this.sql.run(`RELEASE ${name}`);
      }
    };
  }

  /** Changes that still run save their end after this. All of it goes away with the last of them. */
  close(): void {}

  private result() {
    const changes = this.sql.getRowsModified();
    const [found] = this.sql.exec("SELECT last_insert_rowid()");
    return { changes, lastInsertRowid: Number(found?.values[0]?.[0]) };
  }
}

/** Bun takes the names of parameters without the "$" that they have in the text. */
function named([first, ...rest]: Parameters): BindParams {
  if (Array.isArray(first)) return first;
  if (typeof first !== "object" || first === null) {
    return first === undefined ? [] : [first, ...(rest as Value[])];
  }
  return Object.fromEntries(
    Object.entries(first).map(([name, value]) => [`$${name}`, value]),
  );
}
