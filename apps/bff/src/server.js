const app = require("./app");
const { connectDatabases, closeDatabases } = require("./database");
const { validateJwtConfiguration } = require("./auth/guestTokens");
const { preparePasswordVerification } = require("./auth/passwords");
const { logStartupFailure, wrapStartupError } = require("./startupDiagnostics");

const port = process.env.PORT || 3000;

async function startServer() {
  let startupStage = "JWT configuration validation";
  try {
    validateJwtConfiguration();
    startupStage = "password verification initialization";
    await preparePasswordVerification();
    startupStage = "database connection";
    await connectDatabases();

    let hasStartedListening = false;
    startupStage = "HTTP listener initialization";
    const server = app.listen(port, () => {
      hasStartedListening = true;
      console.log(`ResortOS BFF listening on port ${port}`);
    });

    server.on("error", async (error) => {
      const stage = hasStartedListening ? "HTTP server runtime" : "HTTP server listen";
      logStartupFailure(stage, error);
      try {
        await closeDatabases();
      } catch {
        console.error("ResortOS BFF could not close all database connections.");
      }
      process.exitCode = 1;
    });

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;

      server.close(async (error) => {
        if (error) {
          console.error("ResortOS BFF could not close its HTTP server cleanly.");
          process.exitCode = 1;
        }

        try {
          await closeDatabases();
        } catch {
          console.error("ResortOS BFF could not close all database connections.");
          process.exitCode = 1;
        }
      });
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    const startupError = wrapStartupError(startupStage, error);
    logStartupFailure(startupStage, startupError);
    try {
      await closeDatabases();
    } catch {
      console.error("ResortOS BFF could not close all database connections.");
    }
    process.exitCode = 1;
  }
}

startServer();
