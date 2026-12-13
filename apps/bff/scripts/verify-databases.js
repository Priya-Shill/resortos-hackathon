const {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
  getMongoDatabase,
} = require("../src/database");

async function verifyDatabases() {
  try {
    await connectDatabases();

    const postgresResult = await getPostgresPool().query(
      "SELECT table_name FROM information_schema.tables " +
        "WHERE table_schema = 'public' AND table_type = 'BASE TABLE' " +
        "ORDER BY table_name"
    );
    const mongoCollections = await getMongoDatabase()
      .listCollections({}, { nameOnly: true })
      .toArray();

    console.log("PostgreSQL public tables:");
    for (const row of postgresResult.rows) {
      console.log(row.table_name);
    }

    console.log("MongoDB resortos collections:");
    for (const collection of mongoCollections) {
      console.log(collection.name);
    }
  } catch {
    console.error("Database connectivity verification failed.");
    process.exitCode = 1;
  } finally {
    try {
      await closeDatabases();
    } catch {
      console.error("Database connections could not be closed cleanly.");
      process.exitCode = 1;
    }
  }
}

verifyDatabases();
