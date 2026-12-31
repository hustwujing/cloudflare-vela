export function migrate(storage: DurableObjectStorage, name: string, migrations: readonly string[]) {
  const { sql } = storage;
  storage.transactionSync(() => {
    sql.exec("CREATE TABLE IF NOT EXISTS _schema_migrations (version INTEGER PRIMARY KEY)");
    const applied = sql.exec<{ version: number }>(
      "SELECT version FROM _schema_migrations ORDER BY version",
    ).toArray();
    if (applied.length > migrations.length || applied.some((row, i) => row.version !== i + 1)) {
      throw new Error(`Unsupported ${name} schema`);
    }
    for (let i = applied.length; i < migrations.length; i++) {
      sql.exec(migrations[i]);
      sql.exec("INSERT INTO _schema_migrations (version) VALUES (?)", i + 1);
    }
  });
}
