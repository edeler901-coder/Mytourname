const express = require("express");
const playerRoutes = require("./player");
const registrationRoutes = require("./registration");
const tournamentRoutes = require("./tournament");
const matchRoutes = require("./matches");
const knockoutRoutes = require("./knockout");

const router = express.Router();

router.use("/player", playerRoutes);
router.use("/registration", registrationRoutes);
router.use("/tournament", tournamentRoutes);
router.use("/matches", matchRoutes);
router.use("/knockout", knockoutRoutes);

module.exports = router;
