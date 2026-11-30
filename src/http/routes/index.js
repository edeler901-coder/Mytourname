const express = require("express");
const playerRoutes = require("./player");
const registrationRoutes = require("./registration");

const router = express.Router();

router.use("/player", playerRoutes);
router.use("/registration", registrationRoutes);

module.exports = router;
