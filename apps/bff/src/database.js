const { Pool } = require("pg");
const { MongoClient } = require("mongodb");

let postgresPool;
let mongoClient;
let mongoDatabase;

async function connectDatabases() {
  const postgresUrl = process.env.POSTGRES_URL;
  const mongoUrl = process.env.MONGODB_URL;

  if (!postgresUrl || !mongoUrl) {
    throw new Error("POSTGRES_URL and MONGODB_URL must be configured.");
  }

  try {
    postgresPool = new Pool({ connectionString: postgresUrl });
    mongoClient = new MongoClient(mongoUrl);

    const postgresResult = await postgresPool.query(
      "SELECT current_database() AS database_name"
    );
    if (postgresResult.rows[0]?.database_name !== "resortos") {
      throw new Error("PostgreSQL database must be resortos.");
    }

    await mongoClient.connect();
    mongoDatabase = mongoClient.db("resortos");
    await mongoDatabase.command({ ping: 1 });
  } catch (error) {
    try {
      await closeDatabases();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "Database connection failed. Check database availability and configuration.",
        { cause: error }
      );
    }
    throw new Error(
      "Database connection failed. Check database availability and configuration.",
      { cause: error }
    );
  }
}

async function closeDatabases() {
  const closeOperations = [];

  if (postgresPool) {
    closeOperations.push(postgresPool.end());
    postgresPool = undefined;
  }

  if (mongoClient) {
    closeOperations.push(mongoClient.close());
    mongoClient = undefined;
  }

  mongoDatabase = undefined;
  const results = await Promise.allSettled(closeOperations);
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("One or more database connections could not be closed.");
  }
}

function getPostgresPool() {
  if (!postgresPool) {
    throw new Error("PostgreSQL is not connected.");
  }
  return postgresPool;
}

function getMongoDatabase() {
  if (!mongoDatabase) {
    throw new Error("MongoDB is not connected.");
  }
  return mongoDatabase;
}

module.exports = {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
  getMongoDatabase,
};
