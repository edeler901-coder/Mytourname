function createPlayerService(getPlayerDisplayName) {
  async function getPlayerName(req) {
    return getPlayerDisplayName({
      telegramId: String(req.telegramUser.id),
      isSimulator: false,
      firstName: req.telegramUser.first_name,
      username: req.telegramUser.username
    });
  }

  return { getPlayerName };
}

module.exports = { createPlayerService };
