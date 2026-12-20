# Tournament v2 = original system + approved speed-ups
All original features are kept as-is (registration, wallet, brackets, prizes, tie-breaks, bots, simulators, frontend).
Changed (reads only; writes and transactions untouched):
1. matchService.getPermanentBoard: 100 boards loaded once and kept in memory.
2. playerNames.getCachedPlayerDisplayName (60s) used only in winner checks.
3. matchService.readMatchValue: 1s shared read cache used only by GET /api/player/match and getPlayerMatch; every write path clears it.
4. matchScheduler: tournament node cached 10s; finished matches and matches >5 min away are skipped.
Run exactly one instance. Deploy outside 16:20-22:30 Addis time. Test on a separate Firebase database first.
