# Backend Architecture Migration

## Scope

Migrate the production backend from root-level modules into `src/` without changing game behavior, Firebase data paths, API contracts, tournament timing, or Telegram bot behavior.

Work is performed on `refactor/layered-src-architecture`. The `main` branch and Render production service remain unchanged.

## Production entry point today

- `package.json` starts `node server.js`.
- Root `server.js` owns Express setup, static hosting, all production API routes, and process startup.
- It starts tournament setup, simulator creation/scheduling, and the game scheduler.
- It loads both `bot.js` and `adminBot.js`.

## Important compatibility finding

The existing `src/` tree is not a safe replacement for the live backend. Its routes and domain services implement a different API/data model and its Firebase match representation differs from the production root implementation. The headline tournament values (200 entry fee, 32 preliminary groups, 50/30/10/10 prize split) match, but the configuration shape and runtime behavior are not interchangeable. It must be reconciled against the root production implementation before it can become the entry point.

## Required production behavior to preserve

- Existing API endpoints and response shapes, including player profile/balance/history/assignment, match selection/mark/claim, public tournament/bracket/live-match data, and incoming SMS forwarding.
- Existing Firebase Realtime Database paths and transaction behavior.
- Addis Ababa tournament date handling.
- Tournament setup, simulator account creation and scheduling, and match scheduling.
- Both player and admin Telegram bots.
- Static frontend hosting from `public/`.
- Existing environment variable names and Render start command compatibility.

## Target module map

- `src/server.js`: process entry point and startup orchestration.
- `src/app.js`: Express app, middleware, static files, error handling, and route mounting.
- `src/config/firebase.js`: single Firebase Admin initialization and database access.
- `src/config/tournament.js`: production tournament constants (not experimental values).
- `src/auth/telegramAuth.js`: production Telegram Web App authentication.
- `src/routes/registrationRoutes.js`: registration and registration status.
- `src/routes/tournamentRoutes.js`: tournament settings, winners, brackets, assignments, and history-related read endpoints as appropriate.
- `src/routes/matchRoutes.js`: player match, board selection, marks, bingo claims, and public live match.
- `src/routes/statsRoutes.js`: player profile, balance, and tournament statistics.
- `src/routes/webhookRoutes.js`: authenticated incoming payment SMS endpoint.
- `src/services/matchService.js`: production match state and database operations.
- `src/services/drawEngine.js`: draw and bingo rule operations, preserving transaction boundaries.
- `src/services/bracketService.js`: assignment, tournament progression, and bracket operations.
- `src/services/registrationService.js`: production registration and account updates.
- `src/services/statsService.js`: player/tournament statistics and settlement reads.
- `src/workers/matchScheduler.js`: production game scheduler.
- `src/workers/simulatorWorker.js`: simulator setup and scheduler.
- `src/workers/tournamentWorker.js`: tournament setup/progression scheduler.
- `src/bots/telegramBot.js`: player bot.
- `src/bots/adminBot.js`: admin bot (kept separate).

## Migration rule

Do not switch `npm start` to the new entry point until all production routes and workers have been moved, imports have been checked, and tests pass. Do not delete the root compatibility files until the new entry point has been verified.
